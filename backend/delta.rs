//! Changes to stored parts. A part stays text: only its fields and the objects of a slide are told apart.
use super::*;
use json::{Permit, WORK, at_most};
use sqlx::PgConnection;
use std::collections::BTreeMap;

/// The largest part, as PostgreSQL writes it. It adds spaces and writes numbers such as 1e300 with all their digits.
pub(crate) const MAX_PART: usize = 4 * 1024 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct ObjectUpdate<'a> {
    pub(crate) id: String,
    #[serde(borrow)]
    pub(crate) value: &'a RawValue,
}

pub(crate) type Fields<'a> = BTreeMap<String,&'a RawValue>;

/// The fields of a stored part.
pub(crate) fn fields(part: &str) -> Option<Fields<'_>> {
    json::scan(part.as_bytes(),&LIMITS).ok()?;
    serde_json::from_str(part).ok()
}

/// The text of the field `id` of an object.
fn identity(object: &RawValue) -> Option<String> {
    #[derive(Deserialize)]
    struct Named<'a> { #[serde(borrow)] id: &'a RawValue }
    if !object.get().starts_with('{') { return None; }
    serde_json::from_str(serde_json::from_str::<Named>(object.get()).ok()?.id.get()).ok()
}

/// Both parts come from PostgreSQL, which writes equal values with the same text.
pub(crate) fn merge_objects(base: &str, head: &str, changes: &[ObjectUpdate]) -> Result<String, Fault> {
    #[derive(Deserialize)]
    struct Elements<'a>(#[serde(borrow, deserialize_with="at_most::<_,_,10_000>")] Vec<&'a RawValue>);
    if changes.is_empty() || changes.len()>256 { return Err(INVALID); }
    let base = *fields(base).ok_or(INVALID)?.get("elements").ok_or(INVALID)?;
    let mut slide = fields(head).ok_or(STALE)?;
    let stored = head.len();
    let head = *slide.get("elements").ok_or(STALE)?;
    let Elements(from) = serde_json::from_str(base.get()).map_err(|_| INVALID)?;
    let Elements(mut now) = serde_json::from_str(head.get()).map_err(|_| STALE)?;
    let places = |list: &[&RawValue]| list.iter().enumerate().filter_map(|(place,object)| Some((identity(object)?,place))).rev().collect::<BTreeMap<_,_>>();
    let (before,current) = (places(&from),places(&now));
    let mut observed = std::collections::HashSet::new();
    for change in changes {
        if !super::decks::valid_object_id(&change.id) || !observed.insert(&change.id)
            || identity(change.value).as_ref() != Some(&change.id) {
            return Err(INVALID);
        }
        let before = from[*before.get(&change.id).ok_or(STALE)?];
        let place = *current.get(&change.id).ok_or(STALE)?;
        if now[place].get() != before.get() { return Err(STALE); }
        now[place] = change.value;
    }
    let merged = serde_json::value::to_raw_value(&now).map_err(|_| INVALID)?;
    slide.insert("elements".into(),&merged);
    let slide = json::compact(serde_json::to_vec(&slide).map_err(|_| INVALID)?);
    // A slide that is larger already can still be changed, but does not grow.
    if slide.len()>MAX_CONTENT.max(stored) { return Err(TOO_LARGE); }
    String::from_utf8(slide).map_err(|_| INVALID)
}

/// Memory for one request that changes a deck, and the largest stored part that fits into it.
pub(crate) struct Room { _permit: Permit, part: usize }

/// Must run before the request takes a database connection. `changed` are the slides in which single objects change.
pub(crate) async fn room(app: &App, who: &Claims, id: Uuid, body: usize, changed: &[&str]) -> Result<Room, Fault> {
    let part = if changed.is_empty() { 0 } else {
        let largest: i32 = sqlx::query_scalar("SELECT coalesce(max(body_bytes),0) FROM deck_part WHERE organization=$1 AND deck_id=$2 AND part=ANY($3)")
            .bind(&who.organization_id).bind(id).bind(changed).fetch_one(&app.db).await?;
        // Others may save a somewhat larger one meanwhile.
        largest as usize+64*1024
    };
    // The slide at two revisions, the copies of their objects and of the result, and the result on its way to the database.
    let bytes = part*6+body*4+64*1024;
    Ok(Room {_permit:WORK.reserve(Some(who.sub),bytes).await?,part})
}

impl Room {
    /// The text of a part at a revision.
    pub(crate) async fn part(&self, db: &mut PgConnection, org: &str, deck: Uuid, key: &str, revision: i64) -> Result<String, Fault> {
        let (size,body): (Option<i32>,Option<String>) = sqlx::query_as(
            "SELECT body_bytes,CASE WHEN body_bytes<=$5 THEN body::text END FROM deck_part
             WHERE organization=$1 AND deck_id=$2 AND part=$3 AND revision<=$4 ORDER BY revision DESC LIMIT 1")
            .bind(org).bind(deck).bind(key).bind(revision).bind(self.part as i32).fetch_optional(db).await?.ok_or(STALE)?;
        if size.is_none() { return Err(STALE); }
        body.ok_or(UNAVAILABLE)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn merged(base: &str, head: &str, changes: &str) -> Result<Value, Fault> {
        let changes: Vec<ObjectUpdate> = serde_json::from_str(changes).map_err(|_| INVALID)?;
        Ok(serde_json::from_str(&merge_objects(base,head,&changes)?).unwrap())
    }

    #[test]
    fn changes_one_object_and_keeps_what_others_changed() {
        let base = r#"{"id": "s", "notes": "", "elements": [{"id": "a", "x": 1}, {"id": "b", "x": 1}]}"#;
        let head = r#"{"id": "s", "notes": "new", "elements": [{"id": "a", "x": 1}, {"id": "b", "x": 2}]}"#;
        let result = merged(base,head,r#"[{"id":"a","value":{"id":"a","x":5}}]"#).ok().unwrap();
        assert_eq!(result,json!({"id":"s","notes":"new","elements":[{"id":"a","x":5},{"id":"b","x":2}]}));
        let status = |changes: &str| merged(base,head,changes).err().map(|fault| fault.0);
        assert_eq!(status(r#"[{"id":"b","value":{"id":"b","x":5}}]"#),Some(StatusCode::PRECONDITION_FAILED));
        assert_eq!(status(r#"[{"id":"c","value":{"id":"c","x":5}}]"#),Some(StatusCode::PRECONDITION_FAILED));
        for broken in ["[]",r#"[{"id":"a","value":{"id":"b"}}]"#,r#"[{"id":"a","value":{}}]"#,r#"[{"id":"a","value":["a"]}]"#,
            r#"[{"id":"a","value":{"id":"a"}},{"id":"a","value":{"id":"a"}}]"#,r#"[{"id":"a b","value":{"id":"a b"}}]"#] {
            assert_eq!(status(broken),Some(StatusCode::BAD_REQUEST),"{broken}");
        }
        assert!(merged(r#"{"elements": {}}"#,head,r#"[{"id":"a","value":{"id":"a"}}]"#).is_err());
        assert!(merged(base,r#"["a"]"#,r#"[{"id":"a","value":{"id":"a"}}]"#).is_err());
    }
}
