//! Tiny JSON writer (serialization only). The backend never parses JSON
//! from clients in ANE-00, so no parser is needed.

use std::fmt::Write as _;

#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
}

impl Json {
    pub fn obj() -> ObjBuilder {
        ObjBuilder(Vec::new())
    }

    pub fn str(s: impl Into<String>) -> Json {
        Json::Str(s.into())
    }

    pub fn opt_str(s: Option<impl Into<String>>) -> Json {
        s.map(|v| Json::Str(v.into())).unwrap_or(Json::Null)
    }

    pub fn opt_num(n: Option<f64>) -> Json {
        n.map(Json::Num).unwrap_or(Json::Null)
    }

    pub fn render(&self) -> String {
        let mut out = String::new();
        self.write_into(&mut out);
        out
    }

    fn write_into(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => {
                if n.is_finite() {
                    if n.fract() == 0.0 && n.abs() < 1e15 {
                        let _ = write!(out, "{}", *n as i64);
                    } else {
                        let _ = write!(out, "{}", n);
                    }
                } else {
                    out.push_str("null");
                }
            }
            Json::Str(s) => escape_into(s, out),
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write_into(out);
                }
                out.push(']');
            }
            Json::Obj(fields) => {
                out.push('{');
                for (i, (k, v)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    escape_into(k, out);
                    out.push(':');
                    v.write_into(out);
                }
                out.push('}');
            }
        }
    }
}

pub struct ObjBuilder(Vec<(String, Json)>);

impl ObjBuilder {
    pub fn field(mut self, key: &str, value: Json) -> Self {
        self.0.push((key.to_string(), value));
        self
    }
    pub fn build(self) -> Json {
        Json::Obj(self.0)
    }
}

pub fn escape_into(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            // Escape '<' so JSON can never be interpreted as HTML if mis-served.
            '<' => out.push_str("\\u003c"),
            c if (c as u32) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn escapes_special_characters() {
        let j = Json::str("a\"b\\c\n<script>\u{1}");
        let expected = format!("\"a\\\"b\\\\c\\n{}script>\\u0001\"", "\\u003c");
        assert_eq!(j.render(), expected);
        assert!(!j.render().contains('<'));
    }

    #[test]
    fn renders_nested_structures() {
        let j = Json::obj()
            .field("ok", Json::Bool(true))
            .field("n", Json::Num(42.0))
            .field("f", Json::Num(1.5))
            .field("nan", Json::Num(f64::NAN))
            .field("list", Json::Arr(vec![Json::Null, Json::str("x")]))
            .build();
        assert_eq!(
            j.render(),
            r#"{"ok":true,"n":42,"f":1.5,"nan":null,"list":[null,"x"]}"#
        );
    }
}
