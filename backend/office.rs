use super::*;
use base64::engine::general_purpose::STANDARD;
use json::Tree;
use fp_office_provider as office;
use sqlx::{Postgres, Transaction};
use std::collections::{BTreeMap, HashSet};

const ASSET_BLOCK: usize = 900_000;
const CONTRACT_LIMIT: usize = office::MAX_BYTES as usize;
/// The editor has the same limit (`maxDepth` in serialize.ts).
const MAX_DEPTH: usize = 100;
const NEWER: office::Fault = office::Fault(StatusCode::UNPROCESSABLE_ENTITY, "IMPORT_FAILED",
    "This file was made with a newer version of Presentations, which this version cannot read.");

/// The provider keeps up to three copies of a file (8 MiB), or of a coded part of it, beside what this application takes
/// for the content.
const TRANSFER: usize = 24 * 1024 * 1024;

/// Reserves that memory for the requests of the provider that handle a whole file or a part.
pub(super) async fn transfers(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    if !["/import/complete", "/exports", "/export/chunk"].iter().any(|end| request.uri().path().ends_with(end)) {
        return next.run(request).await;
    }
    match json::ANSWERS.reserve(None, TRANSFER).await {
        Ok(memory) => next.run(request).await.map(|body| json::hold(body, memory)),
        Err(reason) => Fault::from(reason).into_response(),
    }
}

/// Memory for the tree of a whole deck, and for the copies of its text on the way to the database.
async fn room(who: &Claims, deck: &[u8]) -> Result<(json::Permit,Option<tokio::sync::SemaphorePermit<'static>>),office::Fault> {
    let size = json::scan(deck,&json::Limits {depth:MAX_DEPTH+1,..LIMITS}).map_err(|_|office::FAILED)?;
    if size.written>CONTRACT_LIMIT { return Err(office::FAILED); }
    // At most two transfers run at once, so the others still get a database connection while this one waits.
    let permit = json::WORK.reserve(Some(who.sub),size.bytes+deck.len()*3+64*1024).await.map_err(Fault::from)?;
    Ok((permit,json::turn(deck.len()).await.map_err(Fault::from)?))
}

impl From<Fault> for office::Fault {
    fn from(error: Fault) -> Self {
        if error.0 == StatusCode::NOT_FOUND { office::MISSING } else { Self(error.0,error.1,error.2) }
    }
}

impl office::Member for Claims {
    fn organization(&self) -> &str { &self.organization_id }
    fn id(&self) -> Uuid { self.sub }
}

impl office::Provider for App {
    type Actor = Claims;
    const PLUGIN: &'static str = PLUGIN;
    const KIND: &'static str = "presentation";
    const OPEN: &'static str = "/presentation";
    const MIME: &'static str = "application/json";
    const EXTENSION: &'static str = ".fpslides";

    fn db(&self) -> &PgPool { &self.db }

    async fn actor(&self, headers: &HeaderMap) -> Result<Claims,office::Fault> {
        Ok(actor(self,headers).await?)
    }

    async fn list(&self, who: &Claims, query: &str, after: Option<Uuid>, count: i64)
        -> Result<Vec<office::Resource>,office::Fault>
    {
        let groups = sharing::listing_groups(self, who).await?;
        Ok(sqlx::query_as(
            "SELECT id,title,updated_at,role FROM (
                SELECT id,title,updated_at,deck_role($1,id,$2,$5) AS role FROM deck
                WHERE organization=$1 AND NOT deleted AND strpos(lower(title),lower($3))>0
                  AND ($4::uuid IS NULL OR id>$4)
             ) available WHERE role IS NOT NULL ORDER BY id LIMIT $6")
            .bind(&who.organization_id).bind(who.sub).bind(query).bind(after).bind(groups).bind(count)
            .fetch_all(&self.db).await?)
    }

    async fn resource(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid)
        -> Result<office::Resource,office::Fault>
    {
        let (title,updated_at) = sqlx::query_as(
            "SELECT title,updated_at FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted FOR SHARE")
            .bind(&who.organization_id).bind(id).fetch_optional(&mut **tx).await?.ok_or(office::MISSING)?;
        let role = sharing::access(self,tx,who,id).await?;
        Ok(office::Resource{id,title,updated_at,role})
    }

    async fn create(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, title: &str, source: Option<&[u8]>)
        -> Result<office::Resource,office::Fault>
    {
        if title.chars().count()>160 { return Err(office::INVALID); }
        decks::has_room(tx,who).await?;
        let id = Uuid::new_v4();
        let empty = if source.is_some() { String::new() } else { empty_deck().to_string() };
        let _room = room(who,source.unwrap_or(empty.as_bytes())).await?;
        let deck = match source {
            Some(data) => {
                let envelope: Envelope = serde_json::from_slice(data).map_err(|_|office::FAILED)?;
                if envelope.format != "fuzzypeanut-presentation" { return Err(office::FAILED); }
                if !matches!(envelope.version, 1 | 2) || envelope.presentation["schema"].as_u64().is_some_and(|schema|schema>1) {
                    return Err(NEWER);
                }
                envelope.presentation
            }
            None => Tree::parse(empty.as_bytes()).map_err(|_|office::FAILED)?,
        };
        validate(&deck)?;
        let (count,parts) = split(&deck,id,title)?;
        drop(deck);
        sqlx::query("INSERT INTO deck (organization,actor,id,title,slide_count) VALUES ($1,$2,$3,$4,$5)")
            .bind(&who.organization_id).bind(who.sub).bind(id).bind(title).bind(count)
            .execute(&mut **tx).await?;
        for (key,body) in parts {
            decks::store(tx,&who.organization_id,who.sub,id,&key,1,Some(&body)).await?;
        }
        record(tx,who,id,1,if source.is_some() {"import"} else {"create"},source.unwrap_or(title.as_bytes())).await?;
        self.resource(tx,who,id).await
    }

    async fn render(&self, tx: &mut Transaction<'_,Postgres>, who: &Claims, resource: &office::Resource)
        -> Result<Vec<u8>,office::Fault>
    {
        let (owner,revision): (Uuid,i64) = sqlx::query_as(
            "SELECT actor,revision FROM deck WHERE organization=$1 AND id=$2 AND NOT deleted")
            .bind(&who.organization_id).bind(resource.id).fetch_one(&mut **tx).await?;
        let reading = json::WORK.reserve(Some(who.sub),CONTRACT_LIMIT*4).await.map_err(Fault::from)?;
        let mut remaining = CONTRACT_LIMIT;
        let mut load = Snapshot {tx,org:&who.organization_id,owner,id:resource.id,revision,remaining:&mut remaining};
        let data = join(&mut load,&resource.title).await?;
        // The text itself is bounded and at most two exports run at once. The new reservation counts it again.
        drop(reading);
        let _room = room(who,&data).await?;
        let envelope: Envelope = serde_json::from_slice(&data).map_err(|_|office::UNAVAILABLE)?;
        validate(&envelope.presentation).map_err(|_|office::Fault(StatusCode::CONFLICT,"EXPORT_UNSUPPORTED",
            "This deck contains unsupported native file content. The original remains available."))?;
        drop(envelope);
        record(tx,who,resource.id,revision,"export",&data).await?;
        Ok(data)
    }
}

const HEAD: &str = r#"{"format":"fuzzypeanut-presentation","version":1"#;

/// The file: the deck with its slides and embedded files. The parts keep the text that they have in the database, without its
/// spaces.
async fn join(load: &mut Snapshot<'_,'_>, title: &str) -> Result<Vec<u8>,office::Fault> {
    let meta = load.part("meta").await?;
    let mut header = delta::fields(&meta).ok_or(office::UNAVAILABLE)?;
    let slides = ids(header.remove("slideIds"))?;
    let assets = ids(header.remove("assetIds"))?;
    let title = serde_json::value::to_raw_value(title).map_err(|_|office::UNAVAILABLE)?;
    header.insert("title".into(),&title);
    header.retain(|key,_|key!="slides" && key!="assets");
    let header = serde_json::to_string(&header).map_err(|_|office::UNAVAILABLE)?;
    let mut data = format!("{HEAD},\"presentation\":{},\"slides\":[",&header[..header.len()-1]);
    for (place,id) in slides.iter().enumerate() {
        if place>0 { data.push(','); }
        data.push_str(&load.part(&format!("slide:{id}")).await?);
    }
    data.push_str("],\"assets\":{");
    for (place,id) in assets.iter().enumerate() {
        let asset = load.part(&format!("asset:{id}")).await?;
        let mut fields = delta::fields(&asset).ok_or(office::UNAVAILABLE)?;
        let chunks: u64 = fields.remove("chunks").and_then(|value|value.get().parse().ok())
            .filter(|count|(1..=CONTRACT_LIMIT.div_ceil(ASSET_BLOCK) as u64).contains(count)).ok_or(office::TOO_LARGE)?;
        fields.remove("data");
        let fields = serde_json::to_string(&fields).map_err(|_|office::UNAVAILABLE)?;
        data.push_str(&format!("{}\"{id}\":{}{}\"data\":\"",if place>0 {","} else {""},&fields[..fields.len()-1],if fields.len()>2 {","} else {""}));
        for seq in 0..chunks {
            // Each piece is a JSON text of its own, so they form one text without their quotation marks.
            let piece = load.part(&format!("chunk:{id}:{seq}")).await?;
            data.push_str(piece.strip_prefix('"').and_then(|piece|piece.strip_suffix('"')).ok_or(office::UNAVAILABLE)?);
        }
        data.push_str("\"}");
    }
    data.push_str("}}}");
    // As in src/model/serialize.ts: earlier releases refuse content of other applications. A text of a member has a backslash
    // before each quotation mark, so it cannot be found here.
    if data.contains(r#""type":"content""#) {
        let at = HEAD.len() - 1;
        data.replace_range(at..=at,"2");
    }
    let data = data.into_bytes();
    if data.len()>CONTRACT_LIMIT { return Err(office::TOO_LARGE); }
    Ok(data)
}

struct Snapshot<'a,'db> {
    tx: &'a mut Transaction<'db,Postgres>,
    org: &'a str,
    owner: Uuid,
    id: Uuid,
    revision: i64,
    remaining: &'a mut usize,
}

impl Snapshot<'_,'_> {
    async fn part(&mut self, key: &str) -> Result<String,office::Fault> {
        let row: (Option<String>, i32) = sqlx::query_as(
            "SELECT CASE WHEN body_bytes<=$6 THEN body::text END,COALESCE(body_bytes,0)
               FROM deck_part WHERE organization=$1 AND actor=$2 AND deck_id=$3 AND part=$4 AND revision<=$5
               AND (superseded IS NULL OR superseded>$5)")
            .bind(self.org).bind(self.owner).bind(self.id).bind(key).bind(self.revision).bind((*self.remaining*2) as i32)
            .fetch_optional(&mut **self.tx).await?.ok_or(office::UNAVAILABLE)?;
        // The spaces that PostgreSQL adds do not count. They at most double a text.
        if row.1 as usize>*self.remaining*2 { return Err(office::TOO_LARGE); }
        let text = json::compact(row.0.ok_or(office::UNAVAILABLE)?.into_bytes());
        *self.remaining = self.remaining.checked_sub(text.len()).ok_or(office::TOO_LARGE)?;
        String::from_utf8(text).map_err(|_|office::UNAVAILABLE)
    }
}

async fn record(tx: &mut Transaction<'_,Postgres>, who: &Claims, id: Uuid, revision: i64, action: &str, source: &[u8])
    -> Result<(),office::Fault>
{
    sqlx::query("INSERT INTO deck_mutation (organization,actor,request_id,digest,deck_id,action,revision) VALUES ($1,$2,$3,$4,$5,$6,$7)")
        .bind(&who.organization_id).bind(who.sub).bind(Uuid::new_v4()).bind(Sha256::digest(source).as_slice())
        .bind(id).bind(action).bind(revision).execute(&mut **tx).await?;
    Ok(())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope<'a> { format: String, version: u8, #[serde(borrow)] presentation: Tree<'a> }

fn empty_deck() -> Value {
    let time = chrono::Utc::now();
    json!({"schema":1,"size":{"w":960,"h":540},
      "theme":{"id":"simple-light","name":"Simple Light","colors":{
        "dk1":"#202124","lt1":"#ffffff","dk2":"#3c4043","lt2":"#f1f3f4",
        "accent1":"#1a73e8","accent2":"#e8710a","accent3":"#188038","accent4":"#d93025",
        "accent5":"#9334e6","accent6":"#12b5cb","hlink":"#1a73e8"
      },"fonts":{"heading":"Roboto","body":"Roboto"}},
      "masters":[{"id":"master","name":"Master","background":{"color":"theme:lt1"},"elements":[]}],
      "layouts":[{"id":"blank","name":"Blank","masterId":"master","elements":[]}],
      "slides":[{"id":"first","layoutId":"blank","elements":[],"background":null,
        "notes":"","hidden":false,"transition":{"type":"none","duration":500},"animations":[]}],
      "assets":{},"guides":{"x":[],"y":[]},"meta":{"created":time,"modified":time}})
}

fn ids(value: Option<&RawValue>) -> Result<Vec<String>,office::Fault> {
    #[derive(Deserialize)]
    struct Ids(#[serde(deserialize_with="json::at_most::<_,_,1000>")] Vec<String>);
    let Ids(items) = value.and_then(|list|serde_json::from_str(list.get()).ok()).ok_or(office::FAILED)?;
    let mut seen = HashSet::new();
    if items.iter().all(|id|decks::valid_object_id(id) && seen.insert(id)) { Ok(items) } else { Err(office::FAILED) }
}

fn collection<'t,'a>(value: &'t Tree<'a>) -> Result<&'t [Tree<'a>],office::Fault> {
    value.as_array().filter(|items|items.len()<=1000).ok_or(office::FAILED)
}

fn identity<'t>(value: &'t Tree) -> Result<&'t str,office::Fault> {
    value["id"].as_str().filter(|id|decks::valid_object_id(id)).ok_or(office::FAILED)
}

fn is_number(value: &Tree) -> bool { matches!(value,Tree::Number(_)) }
fn is_string(value: &Tree) -> bool { matches!(value,Tree::Text(_)) }

fn within(value: &Tree, levels: usize) -> bool {
    match value {
        Tree::List(items) => levels>0 && items.iter().all(|item|within(item,levels-1)),
        Tree::Object(fields) => levels>0 && fields.iter().all(|(_,item)|within(item,levels-1)),
        _ => true,
    }
}

fn optional_number(node: &Tree, key: &str) -> bool {
    node.get(key).is_none_or(is_number)
}

fn text_body(body: &Tree) -> bool {
    let style = |value: &Tree| value.is_object() && optional_number(value,"size")
        && ["font","color","highlight","link"].iter().all(|key| value.get(key).is_none_or(is_string));
    body["insets"].as_array().is_some_and(|items|items.len()==4 && items.iter().all(is_number))
        && style(&body["defaults"]) && optional_number(body,"fitScale")
        && collection(&body["paragraphs"]).is_ok_and(|paragraphs|paragraphs.iter().all(|paragraph|
            ["level","lineHeight","spaceBefore","spaceAfter"].iter().all(|key|optional_number(paragraph,key))
                && collection(&paragraph["runs"]).is_ok_and(|runs|runs.iter().all(|run|
                    style(run) && is_string(&run["text"])))))
}

fn safe_palette(theme: &Tree) -> bool {
    theme["colors"].as_object().is_some_and(|colors| colors.iter().all(|(_,value)|
        value.as_str().is_some_and(|color| color.eq_ignore_ascii_case("transparent") ||
            color.strip_prefix('#').is_some_and(|hex| (3..=8).contains(&hex.len()) &&
                hex.bytes().all(|digit|digit.is_ascii_hexdigit())))))
        && ["heading","body"].iter().all(|font|is_string(&theme["fonts"][font]))
}

/// Checks everything that this release reads. Unknown fields, objects and embedded files of a later release are kept as they
/// are. `MAX_DEPTH` limits their depth, `collection` their number and the callers their size.
fn validate(deck: &Tree) -> Result<(),office::Fault> {
    if !within(deck,MAX_DEPTH) || deck["schema"] != 1 || !safe_palette(&deck["theme"])
        || !["x","y"].iter().all(|key|collection(&deck["guides"][key]).is_ok_and(|items|items.iter().all(is_number)))
        || !["w","h"].iter().all(|key|
        deck["size"][key].as_f64().is_some_and(|value|(1.0..=10000.0).contains(&value))) {
        return Err(office::FAILED);
    }
    let assets = deck["assets"].as_object().filter(|assets|assets.len()<=1000).ok_or(office::FAILED)?;
    let mut pictures = HashSet::new();
    for (key,asset) in assets {
        if identity(asset)? != key.as_ref() { return Err(office::FAILED); }
        if raster(asset) { pictures.insert(key.as_ref()); }
        else if !kept(asset) { return Err(office::FAILED); }
    }
    let mut master_ids = HashSet::new();
    let mut layout_ids = HashSet::new();
    let mut slide_ids = HashSet::new();
    let all = [(collection(&deck["masters"])?,&mut master_ids,""),
               (collection(&deck["layouts"])?,&mut layout_ids,"masterId"),
               (collection(&deck["slides"])?,&mut slide_ids,"layoutId")];
    for (items, seen, reference) in all {
        if items.is_empty() { return Err(office::FAILED); }
        for item in items {
            if !seen.insert(identity(item)?) || (reference!="" && item[reference].as_str().is_none()) {
                return Err(office::FAILED);
            }
            if let Some(asset) = item["background"]["image"].as_str() {
                if !pictures.contains(asset) { return Err(office::FAILED); }
            }
            let mut objects = HashSet::new();
            for element in collection(&item["elements"])? {
                if !objects.insert(identity(element)?) { return Err(office::FAILED); }
                let kind = element["type"].as_str().filter(|kind|!kind.is_empty()).ok_or(office::FAILED)?;
                if !KINDS.contains(&kind) { continue; }
                if !["x","y","w","h","rotation","opacity"].iter().all(|key|is_number(&element[key])) {
                    return Err(office::FAILED);
                }
                match kind {
                    "shape" if is_number(&element["stroke"]["width"]) && text_body(&element["text"]) => {}
                    "image" if is_number(&element["stroke"]["width"])
                        && element["assetId"].as_str().is_some_and(|id|pictures.contains(id)) => {}
                    "line" if is_number(&element["stroke"]["width"]) => {}
                    "table" if is_number(&element["borderWidth"]) && collection(&element["colWidths"])?.iter().all(is_number)
                        && collection(&element["rows"])?.iter().all(|row|is_number(&row["h"]) && collection(&row["cells"]).is_ok_and(|cells|cells.iter().all(|cell|text_body(&cell["text"])))) => {}
                    "chart" if is_number(&element["fontSize"]) && collection(&element["categories"])?.iter().all(is_string)
                        && collection(&element["series"])?.iter().all(|series|is_string(&series["name"]) && collection(&series["values"]).is_ok_and(|values|values.iter().all(is_number))) => {}
                    _ => return Err(office::FAILED),
                }
            }
        }
    }
    if collection(&deck["layouts"])?.iter().any(|row|!master_ids.contains(row["masterId"].as_str().unwrap_or_default()))
        || collection(&deck["slides"])?.iter().any(|row|!layout_ids.contains(row["layoutId"].as_str().unwrap_or_default())) {
        return Err(office::FAILED);
    }
    Ok(())
}

const KINDS: [&str; 5] = ["shape","image","line","table","chart"];
const RASTER: [&str; 5] = ["image/png","image/jpeg","image/gif","image/webp","image/bmp"];

/// A file of another kind, such as a video. It is only kept, never shown, and must be part of the deck and not an address.
fn kept(asset: &Tree) -> bool {
    let Some((prefix,body)) = asset["data"].as_str().and_then(|data|data.split_once(";base64,")) else { return false };
    let Some(mime) = prefix.strip_prefix("data:") else { return false };
    !RASTER.contains(&mime) && asset["mime"].as_str().is_some_and(|kind|!RASTER.contains(&kind)) && STANDARD.decode(body).is_ok()
}

fn raster(asset: &Tree) -> bool {
    let Some(data) = asset["data"].as_str() else { return false };
    let Some((prefix,body)) = data.split_once(";base64,") else { return false };
    let Some(mime) = prefix.strip_prefix("data:") else { return false };
    if asset["mime"].as_str()!=Some(mime) || !is_number(&asset["w"]) || !is_number(&asset["h"]) { return false; }
    let Ok(bytes) = STANDARD.decode(body) else { return false };
    match mime {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
        "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
        "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12)==Some(b"WEBP"),
        "image/bmp" => bytes.starts_with(b"BM"),
        _ => false,
    }
}

/// The parts of an accepted deck, as text, and the number of its slides.
fn split(deck: &Tree, id: Uuid, title: &str) -> Result<(i32,Vec<(String,String)>),office::Fault> {
    let text = |value: &Tree| serde_json::to_string(value).map_err(|_|office::FAILED);
    let slides = deck["slides"].as_array().ok_or(office::FAILED)?;
    let assets = deck["assets"].as_object().ok_or(office::FAILED)?;
    let mut parts = Vec::new();
    for slide in slides {
        let body = text(slide)?;
        // Each editable slide must remain individually saveable through the native editor.
        if body.len()>2_500_000 { return Err(office::TOO_LARGE); }
        parts.push((format!("slide:{}",identity(slide)?),body));
    }
    for (id,asset) in assets {
        let data = asset["data"].as_str().ok_or(office::FAILED)?;
        let mut fields = object(asset,&["data","chunks"])?;
        fields.insert("chunks",json!(data.len().div_ceil(ASSET_BLOCK)).to_string());
        for (seq,chunk) in data.as_bytes().chunks(ASSET_BLOCK).enumerate() {
            let chunk = std::str::from_utf8(chunk).map_err(|_|office::FAILED)?;
            parts.push((format!("chunk:{id}:{seq}"),serde_json::to_string(chunk).map_err(|_|office::FAILED)?));
        }
        parts.push((format!("asset:{id}"),written(&fields)));
    }
    let mut meta = object(deck,&["slides","assets"])?;
    meta.insert("id",json!(id).to_string());
    meta.insert("title",json!(title).to_string());
    meta.insert("slideIds",json!(slides.iter().map(identity).collect::<Result<Vec<_>,_>>()?).to_string());
    meta.insert("assetIds",json!(assets.iter().map(|(id,_)|id.as_ref()).collect::<Vec<_>>()).to_string());
    let meta = written(&meta);
    if meta.len()>2_500_000 { return Err(office::TOO_LARGE); }
    parts.push(("meta".into(),meta));
    Ok((slides.len() as i32,parts))
}

/// The fields of an object as text, without some of them.
fn object<'t>(value: &'t Tree, without: &[&str]) -> Result<BTreeMap<&'t str,String>,office::Fault> {
    value.as_object().ok_or(office::FAILED)?.iter().filter(|(key,_)|!without.contains(&key.as_ref()))
        .map(|(key,field)|Ok((key.as_ref(),serde_json::to_string(field).map_err(|_|office::FAILED)?))).collect()
}

fn written(fields: &BTreeMap<&str,String>) -> String {
    let fields: Vec<_> = fields.iter().map(|(key,text)|format!("{}:{text}",json!(key))).collect();
    format!("{{{}}}",fields.join(","))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;

    fn validate(deck: &Value) -> Result<(),office::Fault> { super::validate(&Tree::parse(deck.to_string().as_bytes()).unwrap()) }
    fn split(deck: &Value) -> (i32,HashMap<String,Value>) {
        let deck = deck.to_string();
        let (count,parts) = super::split(&Tree::parse(deck.as_bytes()).unwrap(),Uuid::from_u128(1),"Title").unwrap();
        (count,parts.into_iter().map(|(key,body)|(key,serde_json::from_str(&body).unwrap())).collect())
    }

    #[test]
    fn native_roundtrip_parts_keep_editable_content_and_asset_ids() {
        let mut deck = empty_deck();
        deck["slides"][0]["notes"] = json!("Notes for the speaker");
        deck["slides"][0]["background"] = json!({"color":"#344455","image":"picture"});
        deck["assets"]["picture"] = json!({"id":"picture","w":1,"h":1,"mime":"image/png",
            "data":"data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2xsAAAAASUVORK5CYII="});
        validate(&deck).unwrap();
        let (count, parts) = split(&deck);
        assert_eq!(count,1);
        assert_eq!(parts["slide:first"],deck["slides"][0]);
        assert_eq!(parts["chunk:picture:0"],deck["assets"]["picture"]["data"]);
        assert_eq!(parts["meta"]["assetIds"],json!(["picture"]));
        assert_eq!((&parts["meta"]["title"],&parts["meta"]["slides"]),(&json!("Title"),&json!(null)));
    }

    #[test]
    fn keeps_content_of_a_later_release() {
        let mut deck = empty_deck();
        deck["sections"] = json!([{"name":"Start"}]);
        deck["slides"][0]["audio"] = json!({"assetId":"song"});
        deck["slides"][0]["elements"] = json!([{"id":"clip","type":"video","x":"later","caption":"<script>","source":{"assetId":"movie"}}]);
        deck["assets"]["movie"] = json!({"id":"movie","mime":"video/mp4","data":"data:video/mp4;codecs=vp9,opus;base64,AAAA","length":3});
        validate(&deck).unwrap();
        let parts = split(&deck).1;
        assert_eq!(parts["slide:first"],deck["slides"][0]);
        assert_eq!(parts["meta"]["sections"],deck["sections"]);
        assert_eq!(parts["asset:movie"]["length"],3);

        let refused = |path: &str, value: Value| {
            let mut changed = deck.clone();
            *changed.pointer_mut(path).unwrap() = value;
            assert!(validate(&changed).is_err(),"{path}");
        };
        let clip = deck["slides"][0]["elements"][0].clone();
        refused("/slides/0/elements/0/id",json!("a b"));
        refused("/slides/0/elements/0/type",json!(""));
        refused("/slides/0/elements/0/type",json!({}));
        refused("/slides/0/elements",json!([clip,clip]));
        refused("/slides/0/elements",json!((0..1001).map(|id|json!({"id":format!("v{id}"),"type":"video"})).collect::<Vec<_>>()));
        refused("/assets/movie/data",json!("https://example.test/movie.mp4"));
        refused("/assets/movie/data",json!("data:image/png;base64,AAAA"));
        refused("/schema",json!(2));
        for data in ["data:video/mp4;base64,AAA","data:video/mp4;base64,AB==","data:video/mp4,AAAA",""] {
            refused("/assets/movie/data",json!(data));
        }
        let mut empty = deck.clone();
        empty["assets"]["movie"]["data"] = json!("data:video/mp4;base64,");
        validate(&empty).unwrap();
        // The deck itself is one of the levels.
        let nested = |levels| (0..levels).fold(json!(1),|value,_|json!([value]));
        let mut deep = deck.clone();
        deep["sections"] = nested(MAX_DEPTH-1);
        validate(&deep).unwrap();
        refused("/sections",nested(MAX_DEPTH));
        // Neither a picture nor a background can show a file that is not an image.
        refused("/slides/0/background",json!({"color":"#ffffff","image":"movie"}));
        refused("/slides/0/elements/0",json!({"id":"p","type":"image","x":0,"y":0,"w":1,"h":1,"rotation":0,"opacity":1,"stroke":{"width":1},"assetId":"movie"}));
    }

    #[test]
    fn rejects_invalid_links_between_parts_and_remote_css_or_assets() {
        let mut deck = empty_deck();
        deck["slides"][0]["layoutId"] = json!("unknown");
        assert!(validate(&deck).is_err());
        let mut deck = empty_deck();
        deck["theme"]["colors"]["accent1"] = json!("url(https://example.test/image.png)");
        assert!(validate(&deck).is_err());
        let mut deck = empty_deck();
        deck["assets"]["picture"] = json!({"id":"picture","w":1,"h":1,"mime":"image/png",
            "data":"https://example.test/image.png"});
        assert!(validate(&deck).is_err());
    }
}
