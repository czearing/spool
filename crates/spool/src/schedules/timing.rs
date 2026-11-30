use super::*;
use chrono::{Datelike, Duration, Local, NaiveTime, TimeZone, Timelike};

pub fn validate(timing: &Timing) -> Result<()> {
    match timing {
        Timing::Interval { minutes } => {
            anyhow::ensure!(
                (1..=525600).contains(minutes),
                "Interval must be 1-525600 minutes"
            );
        }
        Timing::Daily { time, .. } | Timing::Weekly { time, .. } => {
            anyhow::ensure!(
                time.len() == 5 && NaiveTime::parse_from_str(time, "%H:%M").is_ok(),
                "Choose a local time in HH:MM format"
            );
        }
        Timing::Manual => {}
    }
    if let Timing::Weekly { weekday, .. } = timing {
        anyhow::ensure!(
            *weekday < 7,
            "Weekday must be 0 (Monday) through 6 (Sunday)"
        );
    }
    Ok(())
}

pub fn next(timing: &Timing, after: DateTime<Utc>) -> Option<DateTime<Utc>> {
    next_in(timing, after, &Local)
}

fn next_in<T: TimeZone>(timing: &Timing, after: DateTime<Utc>, zone: &T) -> Option<DateTime<Utc>> {
    match timing {
        Timing::Manual => None,
        Timing::Interval { minutes } => {
            after.checked_add_signed(Duration::minutes(i64::from(*minutes)))
        }
        Timing::Daily { time, .. } | Timing::Weekly { time, .. } => {
            let clock = NaiveTime::parse_from_str(time, "%H:%M").ok()?;
            let today = after.with_timezone(zone).date_naive();
            for offset in 0..=8 {
                let date = today.checked_add_signed(Duration::days(offset))?;
                let weekday = date.weekday().num_days_from_monday();
                if matches!(timing, Timing::Daily { weekdays: true, .. } if weekday >= 5)
                    || matches!(timing, Timing::Weekly { weekday: wanted, .. } if *wanted != weekday)
                {
                    continue;
                }
                // During a spring-forward gap, use the first valid minute that day.
                for minute in 0..=180 {
                    let local = date.and_time(clock) + Duration::minutes(minute);
                    if local.date() != date {
                        break;
                    }
                    let candidate = zone.from_local_datetime(&local);
                    if let Some(value) = candidate.earliest() {
                        let utc = value.with_timezone(&Utc);
                        if utc > after {
                            return Some(utc);
                        }
                        // A repeated clock hour represents one occurrence, not two.
                        break;
                    }
                }
            }
            None
        }
    }
}

pub fn due(schedule: &Schedule, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
    let first = schedule.next_run_at?;
    if first > now {
        return None;
    }
    if let Timing::Interval { minutes } = schedule.draft.timing {
        let seconds = i64::from(minutes) * 60;
        return Some(first + Duration::seconds((now - first).num_seconds() / seconds * seconds));
    }
    let mut latest = first;
    let mut cursor = first.max(now - Duration::days(8));
    while let Some(value) = next(&schedule.draft.timing, cursor) {
        if value > now {
            break;
        }
        latest = value;
        cursor = value;
    }
    Some(latest)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn at(value: &str) -> DateTime<Utc> {
        value.parse().unwrap()
    }
    #[test]
    fn calendar_uses_local_time_and_skips_weekends() {
        let zone = chrono::FixedOffset::west_opt(8 * 3600).unwrap();
        let timing = Timing::Daily {
            time: "09:00".into(),
            weekdays: true,
        };
        assert_eq!(
            next_in(&timing, at("2026-11-20T18:00:00Z"), &zone),
            Some(at("2026-11-23T17:00:00Z"))
        );
        let timing = Timing::Weekly {
            time: "09:00".into(),
            weekday: 0,
        };
        assert_eq!(
            next_in(&timing, at("2026-11-23T17:00:00Z"), &zone),
            Some(at("2026-11-30T17:00:00Z"))
        );
    }
}
