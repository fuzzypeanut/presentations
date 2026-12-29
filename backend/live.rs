use super::*;

#[derive(Deserialize,Serialize)]
#[serde(rename_all="camelCase",deny_unknown_fields)]
pub(crate) struct Selection {
    slide_id: String,
    object_ids: Vec<String>,
}

pub(crate) async fn sync(
    app: &App, who: &Claims, id: Uuid, since: Option<i64>, selection: Option<Selection>,
) -> Result<Value, Fault> {
    let tenant = &who.organization_id;
    let groups = sharing::decide(app,who,id).await?;
    let mut tx = app.db.begin().await?;
    let revision: i64 = sqlx::query_scalar(
        "SELECT revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE",
    ).bind(tenant).bind(id).fetch_optional(&mut *tx).await?.ok_or(MISSING)?;
    let role = sharing::role(&mut tx,who,id,&groups).await?;
    let since = since.unwrap_or(revision);
    if since<1 || since>revision { return Err(INVALID); }
    if let Some(selection) = selection {
        if !decks::valid_object_id(&selection.slide_id) || selection.object_ids.len()>64 ||
            selection.object_ids.iter().any(|id| !decks::valid_object_id(id)) { return Err(INVALID); }
        sqlx::query("DELETE FROM deck_presence WHERE organization=$1 AND deck_id=$2 AND expires_at<=now()")
            .bind(tenant).bind(id).execute(&mut *tx).await?;
        sqlx::query("INSERT INTO deck_presence (organization,deck_id,actor,selection,expires_at)
             VALUES ($1,$2,$3,$4,now()+interval '4 seconds')
             ON CONFLICT (organization,deck_id,actor) DO UPDATE SET selection=excluded.selection,expires_at=excluded.expires_at")
            .bind(tenant).bind(id).bind(who.sub).bind(json!(selection)).execute(&mut *tx).await?;
    }
    // Viewers and commenters do not learn the names of removed slides and pictures.
    let keys: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT part FROM deck_part WHERE organization=$1 AND deck_id=$2 AND revision>$3 AND revision<=$4
         AND ($5 OR part='meta' OR COALESCE((
             SELECT body FROM deck_part WHERE organization=$1 AND deck_id=$2 AND part='meta' AND revision<=$4 ORDER BY revision DESC LIMIT 1
           )->(CASE WHEN part LIKE 'slide:%' THEN 'slideIds' ELSE 'assetIds' END)
             ? (CASE WHEN part LIKE 'chunk:%' THEN regexp_replace(substr(part,7),':[^:]*$','') ELSE substr(part,7) END),false))
         ORDER BY part LIMIT 513",
    ).bind(tenant).bind(id).bind(since).bind(revision).bind(decks::earlier(&role)).fetch_all(&mut *tx).await?;
    let peers: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('actor',actor,'selection',selection)
         FROM deck_presence WHERE organization=$1 AND deck_id=$2 AND actor<>$3 AND expires_at>now()
         ORDER BY actor LIMIT 32",
    ).bind(tenant).bind(id).bind(who.sub).fetch_all(&mut *tx).await?;
    tx.commit().await?;
    let reset = keys.len()>512;
    Ok(json!({"revision":revision,"role":role,"peers":peers,"parts":if reset {vec![]} else {keys},"reset":reset}))
}
