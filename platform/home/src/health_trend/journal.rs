//! A copy of the Health trend on Core's own disk, outside every Rollback
//! snapshot tree and the Home backup. A rollback returns PostgreSQL to how it
//! stood before an install; on its next start Core restores the newer rows
//! from here. A Home restored onto new hardware has no journal.
//!
//! One JSON entry per line. A line that doesn't parse, such as one cut short
//! by a crash or naming a service a newer Release added, is skipped.

use std::collections::HashMap;
use std::io::Write;
use std::path::PathBuf;

use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};

use super::{KEPT_FOR, ServiceEvent, TrendSample};
use crate::capabilities::admission_journal::write_fsynced;
use crate::system::Service;

/// Entries past [`KEPT_FOR`] stay until the next compaction, so the file
/// is rewritten once an hour, not on every sample.
const COMPACT_EVERY: Duration = Duration::hours(1);

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum Entry {
    Sample(TrendSample),
    Event(ServiceEvent),
}

#[derive(Debug)]
pub(crate) struct TrendJournal {
    pub(super) path: PathBuf,
    compacted_at: Option<DateTime<Utc>>,
}

impl TrendJournal {
    pub(crate) fn new(path: PathBuf) -> Self {
        Self {
            path,
            compacted_at: None,
        }
    }

    pub(super) fn read(&self) -> std::io::Result<Vec<Entry>> {
        let contents = match std::fs::read_to_string(&self.path) {
            Ok(contents) => contents,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => String::new(),
            Err(error) => return Err(error),
        };
        Ok(contents
            .lines()
            .filter_map(|line| serde_json::from_str(line).ok())
            .collect())
    }

    pub(super) fn append(
        &mut self,
        now: DateTime<Utc>,
        entries: Vec<Entry>,
    ) -> std::io::Result<()> {
        if self
            .compacted_at
            .is_none_or(|compacted| now - compacted >= COMPACT_EVERY)
        {
            let mut all = self.read()?;
            all.extend(entries);
            write_fsynced(&self.path, &lines(&kept(all, now - KEPT_FOR)))?;
            self.compacted_at = Some(now);
            return Ok(());
        }
        std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)?
            .write_all(lines(&entries).as_bytes())
    }
}

/// What PostgreSQL keeps too: samples from the last 24 hours, and events
/// from them or that give a service its current status.
fn kept(entries: Vec<Entry>, oldest: DateTime<Utc>) -> Vec<Entry> {
    let mut latest: HashMap<Service, (DateTime<Utc>, usize)> = HashMap::new();
    for (index, entry) in entries.iter().enumerate() {
        if let Entry::Event(event) = entry {
            let newest = latest.entry(event.service).or_insert((event.at, index));
            if event.at >= newest.0 {
                *newest = (event.at, index);
            }
        }
    }
    entries
        .into_iter()
        .enumerate()
        .filter(|(index, entry)| match entry {
            Entry::Sample(sample) => sample.sampled_at >= oldest,
            Entry::Event(event) => {
                event.at >= oldest || latest.get(&event.service).map(|(_, at)| at) == Some(index)
            }
        })
        .map(|(_, entry)| entry)
        .collect()
}

fn lines(entries: &[Entry]) -> String {
    entries
        .iter()
        .filter_map(|entry| serde_json::to_string(entry).ok())
        .map(|line| line + "\n")
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::system::ServiceStatus;

    fn sample(at: DateTime<Utc>) -> Entry {
        Entry::Sample(TrendSample {
            sampled_at: at,
            cpu_percent: None,
            cpu_temperature_celsius: None,
            memory_used_bytes: None,
            disk_used_bytes: None,
        })
    }

    fn event(service: Service, at: DateTime<Utc>) -> Entry {
        Entry::Event(ServiceEvent {
            service,
            status: ServiceStatus::Up,
            at,
        })
    }

    fn times(entries: &[Entry]) -> Vec<(&'static str, DateTime<Utc>)> {
        entries
            .iter()
            .map(|entry| match entry {
                Entry::Sample(sample) => ("sample", sample.sampled_at),
                Entry::Event(event) => ("event", event.at),
            })
            .collect()
    }

    #[test]
    fn keeps_the_last_24_hours_and_each_services_latest_event() {
        let start = Utc::now();
        let mut journal = TrendJournal::new(crate::test_support::test_file("trend.journal"));
        journal
            .append(
                start,
                vec![
                    sample(start),
                    event(Service::Core, start),
                    event(Service::Zigbee, start),
                ],
            )
            .unwrap();
        let later = start + Duration::hours(24) + Duration::seconds(1);

        journal
            .append(later, vec![sample(later), event(Service::Core, later)])
            .unwrap();

        assert_eq!(
            times(&journal.read().unwrap()),
            [("event", start), ("sample", later), ("event", later)]
        );
    }
}
