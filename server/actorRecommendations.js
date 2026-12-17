async function tmdb(path, key, params = {}) {
  const query = new URLSearchParams({ api_key: key, language: "uk-UA", ...params });
  const response = await fetch(`https://api.themoviedb.org/3${path}?${query}`, {
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error("TMDB request failed");
  return response.json();
}

const normalize = (value) => (typeof value === "string" ? value : "")
  .normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function isInLibrary(credit, library) {
  const form = credit.media_type === "movie" ? "movie" : "series";
  const titles = [credit.title, credit.name, credit.original_title, credit.original_name]
    .map(normalize).filter(Boolean);
  const year = (credit.release_date || credit.first_air_date || "").slice(0, 4);

  return library.some((ticket) => {
    if (ticket?.form !== form) return false;
    if (Number.isSafeInteger(ticket.tmdbId) && ticket.tmdbId > 0) return ticket.tmdbId === credit.id;
    // Старі квитки можуть мати тільки назву та рік.
    return (!ticket.year || !year || ticket.year === year) &&
      [ticket.title, ticket.original].some((title) => titles.includes(normalize(title)));
  });
}

export async function actorRecommendations({ person, scope, format }, library, key) {
  const { results } = await tmdb("/search/person", key, { query: person });
  const actor = results?.find((result) =>
    Number.isSafeInteger(result.id) &&
    [result.name, result.original_name].some((name) => normalize(name) === normalize(person))
  );
  if (!actor) return "TMDB не підтвердила ім’я актора. Спробуйте написати повне ім’я латиницею.";

  const { cast } = await tmdb(`/person/${actor.id}/combined_credits`, key);
  const comparison = scope === "inside" ? library.filter((ticket) => !ticket?.watched) : library;
  const suggestions = new Map();
  const sorted = cast
    .filter((credit) => (credit.media_type === "movie" || credit.media_type === "tv") &&
      (!format || credit.media_type === format) &&
      (credit.title || credit.name) &&
      !/^(self|himself|herself|сам|сама)(?:\s|$)/iu.test(credit.character || ""))
    .sort((a, b) => (b.vote_count || 0) - (a.vote_count || 0));

  for (const credit of sorted) {
    if (isInLibrary(credit, comparison) !== (scope === "inside")) continue;
    suggestions.set(`${credit.media_type}:${credit.id}`, credit);
    if (suggestions.size === 3) break;
  }

  const location = scope === "inside" ? "У черзі цієї каси" : "Поза цією касою";
  if (!suggestions.size) {
    return `${location} немає підтверджених у TMDB збігів для «${actor.name}».`;
  }

  const titles = Array.from(suggestions.values(), (credit, index) => {
    const title = credit.title || credit.name;
    const year = (credit.release_date || credit.first_air_date || "").slice(0, 4);
    return `${index + 1}. «${title}»${year ? ` (${year})` : ""}`;
  });
  return [`${location} · ${actor.name} · за даними TMDB`, ...titles].join("\n");
}
