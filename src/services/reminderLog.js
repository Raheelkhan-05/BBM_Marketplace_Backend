// services/reminderLog.js: the wording of reminder logs, shared by enquiries and tasks.
// These lines are shown in the thread to everyone on it, so they never contain the reminder's note.
const DAY = { timeZone: "Asia/Kolkata", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true };
export const when = (v) => new Date(v).toLocaleString("en-IN", DAY);

const join = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`);

// others: names of the people reminded besides the one who set it
export const setLine = (at, others) => `set a reminder for ${when(at)}${others.length ? `, also notifying ${join(others)}` : ""}`;

// What changed between the saved reminder and the new values; null when nothing did.
// owner: whose reminder it is, when somebody else (an admin) changes it
export function changeLine(old, v, nameOf, owner = "") {
    const added = v.ids.filter((u) => !old.ids.includes(u)).map(nameOf);
    const removed = old.ids.filter((u) => !v.ids.includes(u)).map(nameOf);
    const parts = [
        added.length && `added ${join(added)}`,
        removed.length && `removed ${join(removed)}`,
        v.note !== (old.note || "") && `${v.note ? "updated" : "removed"} the note`,
    ].filter(Boolean);
    const whose = owner ? `${owner}'s` : "the";
    if (new Date(v.at).getTime() !== new Date(old.remind_at).getTime()) {
        return join([`changed ${whose} reminder from ${when(old.remind_at)} to ${when(v.at)}`, ...parts]);
    }
    return parts.length ? `updated ${whose} reminder of ${when(old.remind_at)}: ${join(parts)}` : null;
}

export const deleteLine = (old, owner = "") => `deleted ${owner ? `${owner}'s` : "the"} reminder of ${when(old.remind_at)}`;
