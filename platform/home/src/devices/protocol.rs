/// Device bus protocol behind an MQTT bridge.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Protocol {
    Zigbee,
    Matter,
}

impl Protocol {
    pub fn as_str(self) -> &'static str {
        match self {
            Protocol::Zigbee => "zigbee",
            Protocol::Matter => "matter",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        match value {
            "zigbee" => Some(Protocol::Zigbee),
            "matter" => Some(Protocol::Matter),
            _ => None,
        }
    }
}

impl std::fmt::Display for Protocol {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}
