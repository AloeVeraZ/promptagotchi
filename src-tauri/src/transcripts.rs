//! "Did that turn end with a question for me?"
//!
//! Claude Code records each session in ~/.claude/projects/<folder>/<sessionId>.jsonl. When a
//! turn ends with a question or next step for you (the desktop app's next-step box, a `wrap_up`
//! call with an `ask`), or with a closing message that asks you something, the pet shows "?"
//! instead of "✓". Only the tail of the file is read, and only the question is kept.
use serde_json::Value;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

const TAIL_BYTES: u64 = 768 * 1024;

pub fn transcript_for(projects: &Path, session_id: &str, cwd: Option<&str>) -> Option<PathBuf> {
    let name = format!("{session_id}.jsonl");
    if let Some(c) = cwd {
        let folder: String = c.chars().map(|ch| if ch.is_ascii_alphanumeric() { ch } else { '-' }).collect();
        let f = projects.join(folder).join(&name);
        if f.exists() {
            return Some(f);
        }
    }
    std::fs::read_dir(projects).ok()?.flatten().map(|e| e.path().join(&name)).find(|f| f.exists())
}

fn read_tail(file: &Path) -> Option<String> {
    let mut f = std::fs::File::open(file).ok()?;
    let size = f.metadata().ok()?.len();
    let len = size.min(TAIL_BYTES);
    f.seek(SeekFrom::Start(size - len)).ok()?;
    let mut buf = Vec::with_capacity(len as usize);
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    Some(if len < size { text.split_once('\n').map(|(_, rest)| rest.to_string()).unwrap_or_default() } else { text })
}

/// A real message from you (not a tool result or an internal note) starts a turn.
fn is_your_prompt(d: &Value) -> bool {
    if d["type"] != "user" || d["isMeta"] == true || d["isSidechain"] == true {
        return false;
    }
    match &d["message"]["content"] {
        Value::String(s) => !s.trim().is_empty(),
        Value::Array(items) => items.iter().any(|x| x["type"] == "text" && x["text"].as_str().map(|t| !t.trim().is_empty()).unwrap_or(false)),
        _ => false,
    }
}

/// The last sentence of `text` when it ends with a question mark.
pub fn last_question(text: &str) -> Option<String> {
    let t = text.trim();
    if !t.ends_with('?') {
        return None;
    }
    let mut start = 0;
    let chars: Vec<(usize, char)> = t.char_indices().collect();
    for (i, (idx, c)) in chars.iter().enumerate() {
        let next_ws = chars.get(i + 1).map(|(_, n)| n.is_whitespace()).unwrap_or(false);
        if (*c == '\n') || ((*c == '.' || *c == '!' || *c == '?') && next_ws && i + 1 < chars.len() - 1) {
            start = idx + c.len_utf8();
        }
    }
    let q: String = t[start..].trim().chars().take(300).collect();
    if q.is_empty() { None } else { Some(q) }
}

/// The question your latest turn ended on, if you haven't answered it yet.
pub fn last_turn_ask(projects: &Path, session_id: &str, cwd: Option<&str>) -> Option<String> {
    let file = transcript_for(projects, session_id, cwd)?;
    let tail = read_tail(&file)?;
    let mut closing_text: Option<String> = None;
    for line in tail.lines().rev() {
        if line.is_empty() {
            continue;
        }
        let Ok(d) = serde_json::from_str::<Value>(line) else { continue };
        if is_your_prompt(&d) {
            break; // you've replied since: nothing pending
        }
        if d["type"] != "assistant" || d["isSidechain"] == true {
            continue;
        }
        if let Some(items) = d["message"]["content"].as_array() {
            for c in items.iter().rev() {
                let name = c["name"].as_str().unwrap_or("");
                if c["type"] == "tool_use" && (name == "wrap_up" || name.ends_with("__wrap_up")) {
                    if let Some(ask) = c["input"]["ask"].as_str().filter(|a| !a.trim().is_empty()) {
                        return Some(ask.chars().take(300).collect());
                    }
                }
                if c["type"] == "text" && closing_text.is_none() {
                    closing_text = c["text"].as_str().map(String::from);
                }
            }
        }
    }
    closing_text.and_then(|t| last_question(&t))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn picks_the_closing_question() {
        assert_eq!(last_question("Fixed it. Should I also update the docs?").as_deref(), Some("Should I also update the docs?"));
        assert_eq!(last_question("All done."), None);
        assert_eq!(last_question("Want me to commit?").as_deref(), Some("Want me to commit?"));
    }

    #[test]
    fn reads_next_step_questions_and_skips_answered_ones() {
        let dir = std::env::temp_dir().join(format!("pg-tx-{}", std::process::id()));
        let proj = dir.join("-x-site");
        std::fs::create_dir_all(&proj).unwrap();
        let user = |t: &str| json!({"type":"user","message":{"role":"user","content":t}}).to_string();
        let asst = |c: Value| json!({"type":"assistant","message":{"role":"assistant","content":c}}).to_string();
        let tool_result = json!({"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t","content":"ok"}]}}).to_string();
        let ask = asst(json!([{"type":"tool_use","name":"mcp__ccd_turn__wrap_up","input":{"recap":"r","ask":"Ship it?","blocked":true}}]));
        std::fs::write(proj.join("a.jsonl"), [user("do it"), ask.clone(), tool_result, asst(json!([{"type":"text","text":"Done."}]))].join("\n")).unwrap();
        assert_eq!(last_turn_ask(&dir, "a", Some("/x/site")).as_deref(), Some("Ship it?"));
        std::fs::write(proj.join("b.jsonl"), [ask, user("yes"), asst(json!([{"type":"text","text":"Shipped."}]))].join("\n")).unwrap();
        assert_eq!(last_turn_ask(&dir, "b", Some("/x/site")), None);
        std::fs::write(proj.join("c.jsonl"), [user("hi"), asst(json!([{"type":"text","text":"Fixed the bug. Should I also update the docs?"}]))].join("\n")).unwrap();
        assert_eq!(last_turn_ask(&dir, "c", Some("/x/site")).as_deref(), Some("Should I also update the docs?"));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn finds_running_subagents_from_their_files() {
        let dir = std::env::temp_dir().join(format!("pg-sub-{}", std::process::id()));
        let proj = dir.join("-x-site");
        let subs = proj.join("s1").join("subagents");
        std::fs::create_dir_all(&subs).unwrap();
        std::fs::write(proj.join("s1.jsonl"), "").unwrap();
        let user = |c: Value| json!({"type":"user","message":{"role":"user","content":c}}).to_string();
        let asst = |c: Value, stop: &str| json!({"type":"assistant","message":{"role":"assistant","content":c,"stop_reason":stop}}).to_string();
        // Running: its last record is a tool call.
        std::fs::write(subs.join("agent-aaa.jsonl"), [user(json!("go")), asst(json!([{"type":"tool_use","name":"Read","input":{"file_path":"/x/site/app.ts"}}]), "tool_use")].join("\n")).unwrap();
        std::fs::write(subs.join("agent-aaa.meta.json"), json!({"agentType":"general-purpose","description":"Torque op modes"}).to_string()).unwrap();
        // Running: a new message was just sent to it (SendMessage), nothing done yet.
        std::fs::write(subs.join("agent-bbb.jsonl"), [asst(json!([{"type":"text","text":"Done."}]), "end_turn"), user(json!("one more thing"))].join("\n")).unwrap();
        // Finished: it handed its report back.
        std::fs::write(subs.join("agent-ddd.jsonl"), [user(json!("go")), asst(json!([{"type":"tool_use","name":"SubagentHandback","input":{}}]), "tool_use"), user(json!([{"type":"tool_result","tool_use_id":"t","content":"ok"}]))].join("\n")).unwrap();
        // Finished: its last record is its final reply.
        std::fs::write(subs.join("agent-ccc.jsonl"), [user(json!("go")), asst(json!([{"type":"text","text":"All done."}]), "end_turn")].join("\n")).unwrap();
        let found = active_subagents(&dir, "s1", Some("/x/site"));
        let ids: Vec<&str> = found.iter().map(|f| f.id.as_str()).collect();
        assert!(ids.contains(&"aaa") && ids.contains(&"bbb") && !ids.contains(&"ccc") && !ids.contains(&"ddd"), "{ids:?}");
        let a = found.iter().find(|f| f.id == "aaa").unwrap();
        assert_eq!(a.description, "Torque op modes");
        assert_eq!(a.activity.as_deref(), Some("Reading app.ts"));
        assert_eq!(found.iter().find(|f| f.id == "bbb").unwrap().activity.as_deref(), Some("Thinking…"));
        let _ = std::fs::remove_dir_all(dir);
    }
}

/// A subagent found from its own transcript file.
#[derive(Debug, Clone, PartialEq)]
pub struct FileSub {
    pub id: String,
    pub kind: String,
    pub description: String,
    pub activity: Option<String>,
    pub since: i64,
}

/// A subagent file that hasn't changed for this long is treated as gone, even if it never
/// wrote a final reply (it was interrupted). Long commands can keep one quiet for minutes.
const SUB_QUIET_MS: u128 = 15 * 60 * 1000;
const SUB_TAIL_BYTES: u64 = 96 * 1024;

fn tail_of(file: &Path, bytes: u64) -> Option<String> {
    let mut f = std::fs::File::open(file).ok()?;
    let size = f.metadata().ok()?.len();
    let len = size.min(bytes);
    f.seek(SeekFrom::Start(size - len)).ok()?;
    let mut buf = Vec::with_capacity(len as usize);
    f.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).into_owned();
    Some(if len < size { text.split_once('\n').map(|(_, rest)| rest.to_string()).unwrap_or_default() } else { text })
}

/// Is this subagent still going, and what is it doing? `None` once it has finished: its last
/// record is its final reply (an assistant message that ended its turn).
pub fn subagent_state(file: &Path, cwd: Option<&str>) -> Option<Option<String>> {
    let tail = tail_of(file, SUB_TAIL_BYTES)?;
    let records: Vec<Value> = tail.lines().filter_map(|l| serde_json::from_str::<Value>(l).ok()).collect();
    let last = records.iter().rev().find(|d| matches!(d["type"].as_str(), Some("assistant") | Some("user")))?;
    if last["type"] == "assistant" && last["message"]["stop_reason"] == "end_turn" {
        return None;
    }
    // Or it handed its report back with the SubagentHandback tool, and that went through.
    if last["type"] == "user" && last["message"]["content"].is_array() {
        let handed_back = records.iter().rev().find(|d| d["type"] == "assistant").and_then(|d| d["message"]["content"].as_array())
            .map(|items| items.iter().any(|x| x["type"] == "tool_use" && x["name"] == "SubagentHandback")).unwrap_or(false);
        if handed_back {
            return None;
        }
    }
    // What it's doing: its latest tool call, or thinking when it's between tools.
    let mut activity = None;
    for d in records.iter().rev() {
        if d["type"] == "user" && !d["message"]["content"].is_array() {
            break; // a new message to it: nothing done since
        }
        if d["type"] != "assistant" {
            continue;
        }
        if let Some(items) = d["message"]["content"].as_array() {
            if let Some(t) = items.iter().rev().find(|x| x["type"] == "tool_use") {
                let v = crate::describe::describe_tool(t["name"].as_str().unwrap_or(""), &t["input"], cwd);
                activity = v["text"].as_str().map(String::from);
                break;
            }
        }
    }
    Some(activity.or_else(|| Some("Thinking…".into())))
}

/// The subagents of a session that are running right now, from
/// ~/.claude/projects/<folder>/<sessionId>/subagents/agent-<id>.jsonl (+ .meta.json). This sees
/// every kind, including background subagents and ones resumed with SendMessage, which don't
/// send the SubagentStart / SubagentStop hooks.
pub fn active_subagents(projects: &Path, session_id: &str, cwd: Option<&str>) -> Vec<FileSub> {
    let Some(main) = transcript_for(projects, session_id, cwd) else { return Vec::new() };
    let dir = main.with_extension("").join("subagents");
    let Ok(entries) = std::fs::read_dir(&dir) else { return Vec::new() };
    let now = std::time::SystemTime::now();
    let mut out = Vec::new();
    for e in entries.flatten() {
        let path = e.path();
        let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
        let Some(id) = name.strip_prefix("agent-").and_then(|n| n.strip_suffix(".jsonl")) else { continue };
        let Ok(modified) = e.metadata().and_then(|m| m.modified()) else { continue };
        if now.duration_since(modified).map(|d| d.as_millis() > SUB_QUIET_MS).unwrap_or(false) {
            continue;
        }
        let Some(activity) = subagent_state(&path, cwd) else { continue };
        let meta: Value = std::fs::read_to_string(dir.join(format!("agent-{id}.meta.json"))).ok().and_then(|s| serde_json::from_str(&s).ok()).unwrap_or(Value::Null);
        let kind = meta["agentType"].as_str().unwrap_or("agent").to_string();
        let description = meta["description"].as_str().map(|d| crate::util::clip(d, 60)).unwrap_or_else(|| kind.clone());
        let since = e.metadata().and_then(|m| m.created()).ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok()).map(|d| d.as_millis() as i64).unwrap_or(0);
        out.push(FileSub { id: id.to_string(), kind, description, activity, since });
    }
    out.sort_by_key(|s| s.since);
    out
}
