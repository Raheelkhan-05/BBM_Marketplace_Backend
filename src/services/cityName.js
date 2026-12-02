// Shared city normaliser. Mirrors public.city_norm() in SQL so filters and keys always match.
export const cleanCity = (v) =>
    String(v ?? "")
        .replace(/[^\p{L}\p{N} .'&-]/gu, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60)
        .split(" ")
        .map((w) => (w ? w[0].toUpperCase() + w.slice(1).toLowerCase() : w))
        .join(" ");

export const cityKey = (v) => cleanCity(v).toLowerCase();