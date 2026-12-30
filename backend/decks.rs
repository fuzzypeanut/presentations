use super::*;
use chrono::{DateTime, Utc};

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Input {
    id: Option<Uuid>,
    q: Option<String>,
    sort: Option<String>,
    offset: Option<i64>,
    part: Option<String>,
    at: Option<i64>,
    history: Option<bool>,
    view: Option<String>,
    grants: Option<bool>,
    comments: Option<String>,
    sync: Option<bool>,
    draft_key: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Mutation<'a> {
    operation: String,
    id: Uuid,
    request_id: Uuid,
    title: Option<String>,
    slide_count: Option<i32>,
    /// Every slide, so that a change of all of them is seen as a whole, and `meta`.
    #[serde(borrow, default, deserialize_with = "json::at_most::<_, _, 1001>")]
    parts: Vec<Part<'a>>,
    source: Option<Uuid>,
    #[serde(borrow)]
    grant: Option<&'a RawValue>,
    comment: Option<review::Comment>,
    starred: Option<bool>,
    restore: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Part<'a> {
    key: String,
    #[serde(borrow)]
    body: Option<&'a RawValue>,
    #[serde(borrow)]
    objects: Option<Objects<'a>>,
}

#[derive(Deserialize)]
struct Objects<'a>(#[serde(borrow, deserialize_with = "json::at_most::<_, _, 256>")] Vec<delta::ObjectUpdate<'a>>);

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
struct Summary {
    id: Uuid,
    title: String,
    revision: i64,
    slide_count: i32,
    created_at: DateTime<Utc>,
    updated_at: DateTime<Utc>,
    role: String,
    starred: bool,
}

pub(crate) fn valid_object_id(value: &str) -> bool {
    !value.is_empty() && value.len() <= 100
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

fn valid_key(key: &str) -> bool {
    if key == "meta" {
        return true;
    }
    key.split_once(':').is_some_and(|(kind, value)| {
        matches!(kind, "slide" | "asset" | "chunk")
            && !value.is_empty()
            && value.len() <= 100
            && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-_:".contains(&byte))
    })
}

fn revision(headers: &HeaderMap) -> Result<i64, Fault> {
    let mut values = headers.get_all(header::IF_MATCH).iter();
    let value = values.next().ok_or(REVISION)?.to_str().map_err(|_| INVALID)?;
    if values.next().is_some() {
        return Err(INVALID);
    }
    value.strip_prefix('"').and_then(|value| value.strip_suffix('"'))
        .and_then(|value| value.parse().ok()).filter(|value| *value > 0).ok_or(INVALID)
}

/// Only the owner and editors may read earlier revisions. They can hold content that was removed before the deck was shared.
pub(crate) fn earlier(role: &str) -> bool { matches!(role, "owner" | "editor") }

/// Accepts a part for a viewer or commenter only when it is the present one and the deck still uses it.
async fn current(db: &mut sqlx::PgConnection, org: &str, owner: Uuid, id: Uuid, key: &str, at: i64, revision: i64) -> Result<(), Fault> {
    let changed: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part=$4 AND revision>$5)",
    ).bind(org).bind(owner).bind(id).bind(key).bind(at).fetch_one(&mut *db).await?;
    if changed { return Err(STALE); }
    // A removed picture keeps its parts, which earlier revisions need.
    let (list, name) = match key.split_once(':') {
        None => return Ok(()),
        Some(("slide", name)) => ("slideIds", name),
        Some(("chunk", name)) => ("assetIds", name.rsplit_once(':').map_or(name, |(name, _)| name)),
        Some((_, name)) => ("assetIds", name),
    };
    let used: Option<bool> = sqlx::query_scalar(
        "SELECT COALESCE(body->$5 ? $6,false) FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3
         AND part='meta' AND revision<=$4 ORDER BY revision DESC LIMIT 1",
    ).bind(org).bind(owner).bind(id).bind(revision).bind(list).bind(name).fetch_optional(db).await?;
    if used == Some(true) { Ok(()) } else if at < revision { Err(STALE) } else { Err(MISSING) }
}

/// A stored part. Its revisions never change, so the transaction that checked the access ends before the memory is reserved.
/// A part that was replaced since and is no longer stored is out of date.
async fn part(app: &App, who: &Claims, tx: sqlx::Transaction<'_, sqlx::Postgres>, (owner, revision): (Uuid, i64), id: Uuid, key: &str, at: i64) -> Result<Response, Fault> {
    let mut tx = tx;
    let (revision, size): (i64, Option<i32>) = sqlx::query_as(
        "SELECT revision,body_bytes FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3
         AND part=$4 AND revision <= $5 AND (superseded IS NULL OR superseded > $5)",
    ).bind(&who.organization_id).bind(owner).bind(id).bind(key).bind(at).fetch_optional(&mut *tx).await?.ok_or(
        if at < revision { STALE } else { MISSING })?;
    tx.commit().await?;
    let size = size.ok_or(MISSING)? as usize;
    let mut memory = json::ANSWERS.reserve(Some(who.sub), size * 2 + 4096).await?;
    let body: String = sqlx::query_scalar(
        "SELECT body::text FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part=$4 AND revision=$5",
    ).bind(&who.organization_id).bind(owner).bind(id).bind(key).bind(revision).fetch_optional(&app.db).await?.ok_or(STALE)?;
    memory.keep(size + 4096);
    Ok(([(header::CONTENT_TYPE, "application/json")], json::answer([body], memory)).into_response())
}

async fn read(app: &App, who: &Claims, input: Input) -> Result<Response, Fault> {
    if let (Some(id), Some(key), None | Some(false), None | Some(false), None) = (input.id, &input.part, input.sync, input.draft_key, &input.comments) {
        if !valid_key(key) { return Err(INVALID); }
        let groups = sharing::decide(app, who, id).await?;
        let mut tx = app.db.begin().await?;
        let (owner, revision): (Uuid, i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE",
        ).bind(&who.organization_id).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(&mut tx, who, id, &groups).await?;
        let at = input.at.unwrap_or(revision);
        if at < 1 || at > revision { return Err(MISSING); }
        if !earlier(&role) { current(&mut tx,&who.organization_id,owner,id,key,at,revision).await?; }
        return part(app, who, tx, (owner, revision), id, key, at).await;
    }
    Ok(Json(details(app, who, input).await?).into_response())
}

async fn details(app: &App, who: &Claims, input: Input) -> Result<Value, Fault> {
    if let Some(id) = input.id {
        if input.sync == Some(true) { return live::sync(app,who,id,input.at,None).await; }
        let groups = sharing::decide(app, who, id).await?;
        let mut tx = app.db.begin().await?;
        sqlx::query("SELECT id FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(&mut tx, who, id, &groups).await?;
        if input.draft_key == Some(true) {
            if !matches!(role.as_str(), "owner" | "editor") { return Err(DENIED); }
            let master = &app.draft_key;
            let scope = serde_json::to_vec(&("presentations-draft-v1", &who.organization_id, who.sub, id)).map_err(|_| INVALID)?;
            let key = ring::hmac::sign(master, &scope);
            return Ok(json!({"key": URL_SAFE_NO_PAD.encode(key.as_ref())}));
        }
        let deck: Summary = sqlx::query_as(
            "SELECT id,title,revision,slide_count,created_at,updated_at,$3::text AS role,
             EXISTS (SELECT 1 FROM deck_star WHERE organization=$1 AND deck_id=$2 AND actor=$4) AS starred
             FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted",
        ).bind(&who.organization_id).bind(id).bind(&role).bind(who.sub)
         .fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        if let Some(slide) = input.comments { return review::list(&mut tx,&who.organization_id,id,&role,&slide).await; }
        if input.grants == Some(true) {
            if role != "owner" { return Err(MISSING); }
            let entries = sharing::grants(&mut tx, who, id).await?;
            tx.commit().await?;
            return sharing::named(app, who, id, entries).await;
        }
        if input.history == Some(true) {
            if !earlier(&role) { return Err(DENIED); }
            // The present revision and those that the history keeps.
            let mut revisions: Vec<Value> = sqlx::query_scalar(
                "SELECT jsonb_build_object('revision',revision,'changedAt',occurred_at,'operation',action)
                 FROM deck_mutation WHERE organization=$1 AND deck_id=$2
                 AND action IN ('create','save','rename','duplicate','restore','import') AND (kept IS NOT NULL OR revision=$4)
                 AND ($3::bigint IS NULL OR revision < $3) ORDER BY revision DESC LIMIT 51",
            ).bind(&who.organization_id).bind(id).bind(input.at).bind(deck.revision)
             .fetch_all(&mut *tx).await?;
            let before = (revisions.len() > 50).then(|| revisions[49]["revision"].clone());
            revisions.truncate(50);
            // Whether the present revision would find no place before a change of all slides.
            let paused: bool = sqlx::query_scalar(
                "SELECT NOT history_room($1,$2,(SELECT coalesce(sum(pg_column_size(body)),0) FROM deck_part
                     WHERE organization=$1 AND deck_id=$2 AND superseded IS NULL AND (part='meta' OR part LIKE 'slide:%'))::bigint)",
            ).bind(&who.organization_id).bind(id).fetch_one(&mut *tx).await?;
            return Ok(json!({"items": revisions, "before": before, "paused": paused}));
        }
        return Ok(json!(deck));
    }
    let offset = input.offset.unwrap_or(0);
    let q = input.q.unwrap_or_default();
    if !(0..=100_000).contains(&offset) || q.len() > 200 { return Err(INVALID); }
    let ordering = match input.sort.as_deref().unwrap_or("recent") {
        "recent" => "updated_at DESC, id DESC",
        "name" => "lower(title), id",
        _ => return Err(INVALID),
    };
    let view = input.view.as_deref().unwrap_or("recent");
    if !matches!(view, "personal" | "recent" | "shared" | "starred") { return Err(INVALID); }
    let groups = if view == "personal" { vec![] } else { sharing::listing_groups(app, who).await? };
    let sql = format!(
        "SELECT id,title,revision,slide_count,created_at,updated_at,role,starred FROM (
           SELECT d.*,deck_role($1,id,$2,$5) AS role,
                  EXISTS (SELECT 1 FROM deck_star WHERE organization=$1 AND deck_id=d.id AND actor=$2) AS starred
           FROM deck d WHERE organization=$1 AND NOT deleted AND strpos(lower(title),lower($3))>0
         ) available WHERE role IS NOT NULL AND CASE $6
           WHEN 'personal' THEN role='owner' WHEN 'shared' THEN role<>'owner'
           WHEN 'starred' THEN starred ELSE true END
         ORDER BY {ordering} LIMIT 25 OFFSET $4"
    );
    let mut records: Vec<Summary> = sqlx::query_as(&sql).bind(&who.organization_id)
        .bind(who.sub).bind(q).bind(offset).bind(groups).bind(view).fetch_all(&app.db).await?;
    let next = (records.len() == 25).then_some(offset + 24);
    records.truncate(24);
    Ok(json!({"items":records,"next":next}))
}

/// Whether the member may store another deck. Only their own decks count, without the history. Deleted ones do, because their
/// content stays.
pub(crate) async fn has_room(db: &mut sqlx::PgConnection, who: &Claims) -> Result<(), Fault> {
    let limit = settings::member_storage(&mut *db).await?;
    let stored: i64 = sqlx::query_scalar(
        "SELECT coalesce(sum(pg_column_size(body)),0)::bigint FROM deck_part WHERE organization=$1 AND actor=$2 AND superseded IS NULL",
    ).bind(&who.organization_id).bind(who.sub).fetch_one(db).await?;
    if stored < limit { Ok(()) } else { Err(FULL) }
}

pub(crate) async fn store(db: &mut sqlx::PgConnection, org: &str, owner: Uuid, id: Uuid, key: &str, revision: i64, body: Option<&str>) -> Result<(), Fault> {
    let size: Option<i32> = sqlx::query_scalar(
        "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body) VALUES ($1,$2,$3,$4,$5,$6::text::jsonb) RETURNING body_bytes",
    ).bind(org).bind(owner).bind(id).bind(key).bind(revision).bind(body).fetch_one(db).await?;
    if size.is_some_and(|size| size as usize > delta::MAX_PART) { return Err(TOO_LARGE); }
    Ok(())
}

async fn write(app: &App, who: &Claims, headers: &HeaderMap, body: Bytes) -> Result<Value, Fault> {
    // The database writes every number out.
    if json::scan(&body, &LIMITS)?.written > delta::MAX_PART { return Err(TOO_LARGE); }
    let mutation: Mutation = serde_json::from_slice(&body).map_err(|_| INVALID)?;
    let action = mutation.operation.as_str();
    if !matches!(action, "create" | "save" | "rename" | "delete" | "duplicate" | "share" | "comment" | "star" | "restore")
        || mutation.id.is_nil() || mutation.request_id.is_nil() {
        return Err(INVALID);
    }
    if (action=="share") != mutation.grant.is_some() || (action=="comment") != mutation.comment.is_some()
        || (action=="star") != mutation.starred.is_some() || (action=="restore") != mutation.restore.is_some() {
        return Err(INVALID);
    }
    let title = mutation.title.as_deref().map(str::trim);
    if title.is_some_and(|value| value.is_empty() || value.chars().count() > 160 || value.chars().any(char::is_control))
        || mutation.slide_count.is_some_and(|value| !(1..=1000).contains(&value)) {
        return Err(INVALID);
    }
    let parts = mutation.parts;
    let mut keys = std::collections::HashSet::new();
    if parts.iter().any(|part| !valid_key(&part.key) || !keys.insert(part.key.clone())) {
        return Err(INVALID);
    }
    let needs_revision = !matches!(action, "create" | "duplicate" | "share" | "comment" | "star");
    let expected = if needs_revision { Some(revision(headers)?) } else { None };
    let digest = Sha256::new().chain_update(&body).chain_update(expected.unwrap_or(0).to_be_bytes()).finalize();
    if parts.iter().any(|part| part.objects.is_some() && (action != "save" || !part.key.starts_with("slide:") || part.body.is_some())) {
        return Err(INVALID);
    }
    // Authorization is asked before memory, a connection or a lock is taken.
    let groups = sharing::decide(app, who, mutation.id).await?;
    let change = match mutation.grant {
        Some(grant) => Some(sharing::prepare(app, who, mutation.id, grant.get().as_bytes()).await?),
        None => None,
    };
    let changed: Vec<&str> = parts.iter().filter(|part| part.objects.is_some()).map(|part| part.key.as_str()).collect();
    let room = delta::room(app, who, mutation.id, body.len(), &changed).await?;
    let mut tx = app.db.begin().await?;
    let org = &who.organization_id;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("presentations:{org}:{}:{}", who.sub, mutation.request_id)).execute(&mut *tx).await?;
    let previous: Option<(Vec<u8>, Uuid, i64)> = sqlx::query_as(
        "SELECT digest,deck_id,revision FROM deck_mutation WHERE organization=$1 AND actor=$2 AND request_id=$3",
    ).bind(org).bind(who.sub).bind(mutation.request_id).fetch_optional(&mut *tx).await?;
    if let Some((existing, id, revision)) = previous {
        if existing != digest.as_slice() { return Err(REPLAY); }
        if action != "delete" {
            sqlx::query("SELECT id FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE")
                .bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            sharing::role(&mut tx, who, id, &groups).await?;
        }
        return Ok(json!({"id":id,"revision":revision}));
    }
    let id = mutation.id;
    let mut owner = who.sub;
    let mut audited = action;
    let next = if matches!(action, "share"|"comment"|"star") {
        if title.is_some() || !parts.is_empty() || mutation.source.is_some() || mutation.slide_count.is_some() { return Err(INVALID); }
        let current: i64 = sqlx::query_scalar(
            "SELECT revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR UPDATE",
        ).bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        let role = sharing::role(&mut tx,who,id,&groups).await?;
        if let Some(change) = change {
            if role!="owner" { return Err(DENIED); }
            audited = sharing::grant(&mut tx,who,id,change).await?;
        } else if let Some(comment) = mutation.comment {
            audited = review::apply(&mut tx,who,id,current,&role,comment).await?;
        } else if mutation.starred==Some(true) {
            sqlx::query("INSERT INTO deck_star (organization,deck_id,actor) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING")
                .bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
        } else {
            sqlx::query("DELETE FROM deck_star WHERE organization=$1 AND deck_id=$2 AND actor=$3")
                .bind(org).bind(id).bind(who.sub).execute(&mut *tx).await?;
        }
        current
    } else if let Some(expected) = expected {
        if mutation.source.is_some() || (action != "save" && !parts.is_empty())
            || (action == "rename" && title.is_none()) {
            return Err(INVALID);
        }
        let (actual_owner, current): (Uuid,i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR UPDATE",
        ).bind(org).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
        owner = actual_owner;
        let role = sharing::role(&mut tx, who, id, &groups).await?;
        if role != "owner" && (role != "editor" || !matches!(action,"save"|"restore")) { return Err(DENIED); }
        if expected > current || (current != expected && action != "save") { return Err(STALE); }
        for part in &parts {
            if part.objects.is_some() || current == expected { continue; }
            let same: bool = sqlx::query_scalar(
                // A part that changed since and is no longer stored as it was counts as different.
                "WITH saved AS (SELECT revision,superseded,body FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part=$4)
                 SELECT NOT EXISTS (SELECT FROM saved WHERE revision>$5)
                     OR coalesce((SELECT body IS NOT DISTINCT FROM (SELECT body FROM saved WHERE superseded IS NULL)
                         FROM saved WHERE revision<=$5 AND superseded>$5),false)",
            ).bind(org).bind(owner).bind(id).bind(&part.key).bind(expected).fetch_one(&mut *tx).await?;
            if !same { return Err(STALE); }
        }
        if current != expected && (title.is_some() || mutation.slide_count.is_some())
            && !keys.contains("meta") { return Err(STALE); }
        if action == "rename" {
            let renamed = sqlx::query(
                "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body)
                 SELECT organization,actor,deck_id,part,$5,jsonb_set(body,'{title}',to_jsonb($6::text)) FROM (
                     SELECT * FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part='meta' AND revision<=$4
                     ORDER BY revision DESC LIMIT 1) meta
                 WHERE jsonb_typeof(body)='object'",
            ).bind(org).bind(owner).bind(id).bind(current).bind(current+1).bind(title).execute(&mut *tx).await?;
            if renamed.rows_affected() != 1 { return Err(MISSING); }
        }
        if let Some(target) = mutation.restore {
            if target<1 || target>current || !parts.is_empty() || title.is_some() || mutation.slide_count.is_some() {
                return Err(INVALID);
            }
            // Only a kept revision has all its parts.
            let kept: bool = sqlx::query_scalar(
                "SELECT EXISTS (SELECT FROM deck_mutation WHERE organization=$1 AND deck_id=$2 AND revision=$3 AND kept IS NOT NULL)",
            ).bind(org).bind(id).bind(target).fetch_one(&mut *tx).await?;
            if !kept && target != current { return Err(MISSING); }
            let (count, original): (Option<i32>, Option<String>) = sqlx::query_as(
                "SELECT CASE WHEN jsonb_typeof(body->'slideIds')='array' THEN jsonb_array_length(body->'slideIds') END,
                     CASE WHEN jsonb_typeof(body->'title')='string' THEN body->>'title' END
                 FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part='meta' AND revision<=$4
                 AND (superseded IS NULL OR superseded>$4)",
            ).bind(org).bind(owner).bind(id).bind(target).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            let count = count.filter(|count| (1..=1000).contains(count)).ok_or(INVALID)?;
            let original = original.filter(|title| !title.is_empty() && title.chars().count()<=160).ok_or(INVALID)?;
            sqlx::query("UPDATE deck SET title=$4,slide_count=$5 WHERE organization=$1 AND actor=$2 AND id=$3")
                .bind(org).bind(owner).bind(id).bind(original).bind(count).execute(&mut *tx).await?;
            sqlx::query(
                "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body)
                 SELECT $1,$2,$3,head.part,$5,old.body
                 FROM (SELECT part,body FROM deck_part
                       WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND superseded IS NULL) head
                 LEFT JOIN (SELECT part,body FROM deck_part
                       WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND revision <= $4
                         AND (superseded IS NULL OR superseded > $4)) old USING(part)
                 WHERE old.body IS DISTINCT FROM head.body",
            ).bind(org).bind(owner).bind(id).bind(target).bind(current+1).execute(&mut *tx).await?;
        }
        sqlx::query_scalar::<_, i64>(
            "UPDATE deck SET title=COALESCE($4,title), slide_count=COALESCE($5,slide_count),
               deleted=$6, updated_at=now(), revision=revision+1
             WHERE organization=$1 AND actor=$2 AND id=$3 RETURNING revision",
        ).bind(org).bind(owner).bind(id).bind(title).bind(mutation.slide_count).bind(action == "delete")
         .fetch_one(&mut *tx).await?
    } else {
        let title = title.ok_or(INVALID)?;
        has_room(&mut tx, who).await?;
        let source = if action == "duplicate" {
            if !parts.is_empty() { return Err(INVALID); }
            let source = mutation.source.ok_or(INVALID)?;
            let count: i32 = sqlx::query_scalar(
                "SELECT slide_count FROM deck WHERE organization=$1 AND actor=$2 AND id=$3 AND NOT deleted FOR SHARE",
            ).bind(org).bind(who.sub).bind(source).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
            Some((source, count))
        } else {
            if mutation.source.is_some() || !keys.contains("meta") {
                return Err(INVALID);
            }
            None
        };
        let count = source.map(|(_, count)| count).or(mutation.slide_count).ok_or(INVALID)?;
        if sqlx::query(
            "INSERT INTO deck (organization,actor,id,title,slide_count) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        ).bind(org).bind(who.sub).bind(id).bind(title).bind(count).execute(&mut *tx).await?.rows_affected() == 0 {
            return Err(REPLAY);
        }
        if let Some((source, _)) = source {
            sqlx::query(
                "INSERT INTO deck_part (organization,actor,deck_id,part,revision,body)
                 SELECT $1,$2,$3,part,1,body FROM deck_part
                 WHERE organization=$1 AND actor=$2 AND deck_id=$4 AND superseded IS NULL AND body IS NOT NULL",
            ).bind(org).bind(who.sub).bind(id).bind(source).execute(&mut *tx).await?;
        }
        1
    };
    for part in parts {
        let merged = match &part.objects {
            Some(Objects(objects)) => {
                let base = room.part(&mut tx,org,id,&part.key,expected.ok_or(INVALID)?).await?;
                let head = room.part(&mut tx,org,id,&part.key,next-1).await?;
                Some(delta::merge_objects(&base,&head,objects)?)
            }
            None => None,
        };
        let body = merged.as_deref().or(part.body.map(RawValue::get));
        if part.key == "meta" {
            // The list of slides decides how many there are.
            let count = body.and_then(delta::slides).ok_or(INVALID)?;
            sqlx::query("UPDATE deck SET slide_count=$3 WHERE organization=$1 AND id=$2")
                .bind(org).bind(id).bind(count).execute(&mut *tx).await?;
        } else if part.key.starts_with("slide:") && body.is_some_and(|body| !delta::is_slide(body)) {
            return Err(INVALID);
        }
        store(&mut tx,org,owner,id,&part.key,next,body).await?;
    }
    if expected.is_some() && action != "delete" {
        sqlx::query("SELECT settle_deck($1,$2,$3,$4)").bind(org).bind(id).bind(who.sub).bind(action == "restore").execute(&mut *tx).await?;
    }
    if matches!(action, "create" | "save") {
        // A second record for the audit when the change put in or renewed content of another application (PRD 0101). A copy on
        // another slide counts too.
        sqlx::query(
            "WITH content AS (
                 SELECT p.revision,ARRAY[e->'id',e->'provider',e->'reference',e->'live',e->'takenAt',e->'table',e->'picture'] AS element
                 FROM deck_part p CROSS JOIN unnest(ARRAY['$.elements[*]','$.layouts[*].elements[*]','$.masters[*].elements[*]']::jsonpath[]) place
                 CROSS JOIN LATERAL jsonb_path_query(p.body,place) e
                 WHERE p.organization=$1 AND p.actor=$8 AND p.deck_id=$5 AND (p.part='meta' OR p.part LIKE 'slide:%')
                   AND (p.revision=$7 OR p.superseded=$7) AND e->>'type'='content')
             INSERT INTO deck_mutation (organization,actor,request_id,digest,deck_id,action,revision)
             SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS (
                 SELECT FROM content new WHERE revision=$7
                 AND NOT EXISTS (SELECT FROM content old WHERE old.revision<$7 AND old.element IS NOT DISTINCT FROM new.element))",
        ).bind(org).bind(who.sub).bind(Uuid::new_v4()).bind(digest.as_slice()).bind(id).bind("insert_content")
         .bind(next).bind(owner).execute(&mut *tx).await?;
    }
    sqlx::query(
        "INSERT INTO deck_mutation (organization,actor,request_id,digest,deck_id,action,revision)
         VALUES ($1,$2,$3,$4,$5,$6,$7)",
    ).bind(org).bind(who.sub).bind(mutation.request_id).bind(digest.as_slice()).bind(id).bind(audited)
     .bind(next).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(json!({"id":id,"revision":next}))
}

pub(crate) async fn serve(
    State(app): State<Arc<App>>, Query(input): Query<Input>, method: Method, headers: HeaderMap, payload: Bytes,
) -> Result<Response, Fault> {
    let who = actor(&app, &headers).await?;
    if method == Method::GET {
        read(&app, &who, input).await
    } else if method == Method::POST && input.sync==Some(true) {
        if payload.len()>8192 { return Err(INVALID); }
        let selection=serde_json::from_slice(&payload).map_err(|_|INVALID)?;
        Ok(Json(live::sync(&app,&who,input.id.ok_or(INVALID)?,input.at,Some(selection)).await?).into_response())
    } else if method == Method::POST {
        Ok(Json(write(&app, &who, &headers, payload).await?).into_response())
    } else {
        Err(Fault(StatusCode::METHOD_NOT_ALLOWED, "METHOD_NOT_ALLOWED", "This method is unavailable."))
    }
}
