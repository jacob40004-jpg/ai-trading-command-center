import { useProfiles } from "../api/client";
import { journalProfile, useJournalProfile } from "../state/profile";

export function EnvBadge({ env }: { env: string }) {
  const cls = env === "live" ? "bad" : env === "paper" ? "accent" : "warn";
  return <span className={`chip ${cls}`}>{env === "development" ? "DEV" : env.toUpperCase()}</span>;
}

export function ProfilePicker() {
  const profiles = useProfiles();
  const p = useJournalProfile();
  const current = profiles.data?.profiles.find((x) => x.profile_id === p);
  return (
    <span style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>
      <select value={p} onChange={(e) => journalProfile.set(e.target.value)}>
        {(profiles.data?.profiles ?? []).map((x) => (
          <option key={x.profile_id} value={x.profile_id}>
            {x.display_name}
          </option>
        ))}
      </select>
      {current && <EnvBadge env={current.environment} />}
    </span>
  );
}
