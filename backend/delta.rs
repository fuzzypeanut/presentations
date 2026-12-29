//! Changes to stored parts. A part stays text: only its fields and the objects of a slide are told apart.
use super::*;
use json::{Permit, WORK};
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

/// The number of slides that the part `meta` names.
pub(crate) fn slides(meta: &str) -> Option<i32> {
    #[derive(Deserialize)]
    struct Meta { #[serde(rename="slideIds",deserialize_with="json::at_most::<_,_,1000>")] slides: Vec<String> }
    let count = serde_json::from_str::<Meta>(meta).ok()?.slides.len();
    (count > 0).then_some(count as i32)
}

pub(crate) fn is_slide(part: &str) -> bool {
    #[derive(Deserialize)]
    struct Slide<'a> { #[serde(borrow)] elements: &'a RawValue }
    part.starts_with('{') && serde_json::from_str::<Slide>(part).is_ok_and(|slide| slide.elements.get().starts_with('['))
}

/// The text of the field `id` of an object.
fn identity(object: &RawValue) -> Option<String> {
    #[derive(Deserialize)]
    struct Named<'a> { #[serde(borrow)] id: &'a RawValue }
    if !object.get().starts_with('{') { return None; }
    serde_json::from_str(serde_json::from_str::<Named>(object.get()).ok()?.id.get()).ok()
}

/// Visits the objects of a slide one after the other. A slide can have very many, so they are not collected.
fn each<'a>(elements: &'a RawValue, visit: impl FnMut(&'a RawValue)) -> serde_json::Result<()> {
    struct Each<F>(F);
    impl<'a, F: FnMut(&'a RawValue)> serde::de::Visitor<'a> for Each<F> {
        type Value = ();
        fn expecting(&self, out: &mut std::fmt::Formatter) -> std::fmt::Result { out.write_str("a list of objects") }
        fn visit_seq<A: serde::de::SeqAccess<'a>>(mut self, mut list: A) -> Result<(), A::Error> {
            while let Some(object) = list.next_element::<&'a RawValue>()? { (self.0)(object); }
            Ok(())
        }
    }
    serde::Deserializer::deserialize_seq(&mut serde_json::Deserializer::from_str(elements.get()), Each(visit))
}

/// Both parts come from PostgreSQL, which writes equal values with the same text.
pub(crate) fn merge_objects(base: &str, head: &str, changes: &[ObjectUpdate]) -> Result<String, Fault> {
    if changes.is_empty() || changes.len()>256 { return Err(INVALID); }
    let base = *fields(base).ok_or(INVALID)?.get("elements").ok_or(INVALID)?;
    let mut slide = fields(head).ok_or(STALE)?;
    let stored = head.len();
    let head = *slide.get("elements").ok_or(STALE)?;
    // The changed objects, each with its text at the revision that the member saw.
    let mut open = BTreeMap::new();
    for change in changes {
        if !super::decks::valid_object_id(&change.id) || identity(change.value).as_ref() != Some(&change.id)
            || open.insert(change.id.clone(),(change.value,None)).is_some() {
            return Err(INVALID);
        }
    }
    each(base,|object| if let Some((_,before)) = identity(object).and_then(|id| open.get_mut(&id)) {
        before.get_or_insert(object.get());
    }).map_err(|_| INVALID)?;
    let mut merged = String::with_capacity(head.get().len()+changes.iter().map(|change| change.value.get().len()).sum::<usize>()+2);
    let mut stale = false;
    each(head,|object| {
        merged.push(if merged.is_empty() {'['} else {','});
        // Each is replaced once, where its ID comes first.
        let change = if open.is_empty() {None} else {identity(object).and_then(|id| open.remove(&id))};
        merged.push_str(match change {
            Some((value,before)) => { stale |= before != Some(object.get()); value.get() }
            None => object.get(),
        });
    }).map_err(|_| STALE)?;
    if stale || !open.is_empty() { return Err(STALE); }
    merged.push(']');
    let merged = RawValue::from_string(merged).map_err(|_| INVALID)?;
    slide.insert("elements".into(),&merged);
    let slide = json::compact(serde_json::to_vec(&slide).map_err(|_| INVALID)?);
    // A slide that is larger already can still be changed, but does not grow.
    if slide.len()>MAX_CONTENT.max(stored) { return Err(TOO_LARGE); }
    String::from_utf8(slide).map_err(|_| INVALID)
}

/// Memory for one request that changes a deck, and the largest stored part that fits into it.
pub(crate) struct Room { _permit: Permit, _turn: Option<tokio::sync::SemaphorePermit<'static>>, part: usize }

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
    let permit = WORK.reserve(Some(who.sub),bytes).await?;
    Ok(Room {_permit:permit,_turn:json::turn(body.max(part)).await?,part})
}

impl Room {
    /// The text of a part at a revision.
    pub(crate) async fn part(&self, db: &mut PgConnection, org: &str, deck: Uuid, key: &str, revision: i64) -> Result<String, Fault> {
        let (size,body): (Option<i32>,Option<String>) = sqlx::query_as(
            "SELECT body_bytes,CASE WHEN body_bytes<=$5 THEN body::text END FROM deck_part
             WHERE organization=$1 AND deck_id=$2 AND part=$3 AND revision<=$4 AND (superseded IS NULL OR superseded>$4)")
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
        // As many objects as a slide can be saved with.
        let many = format!(r#"{{"elements": [{}]}}"#,(0..20_000).map(|n| format!(r#"{{"id": "o{n}"}}"#)).collect::<Vec<_>>().join(", "));
        assert_eq!(merged(&many,&many,r#"[{"id":"o19999","value":{"id":"o19999","x":5}}]"#).ok().unwrap()["elements"][19_999]["x"],5);
        assert!(merged(r#"{"elements": {}}"#,head,r#"[{"id":"a","value":{"id":"a"}}]"#).is_err());
        assert!(merged(base,r#"["a"]"#,r#"[{"id":"a","value":{"id":"a"}}]"#).is_err());
    }
}
