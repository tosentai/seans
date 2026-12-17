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

const titleOf = (item) => item.title || item.name;
const yearOf = (item) => (item.release_date || item.first_air_date || "").slice(0, 4);
const titlesOf = (item) => [item.title, item.name, item.original_title, item.original_name]
  .map(normalize).filter(Boolean);
const matchesFormat = (item, format) =>
  (item.media_type === "movie" || item.media_type === "tv") && (!format || item.media_type === format);

function isInLibrary(credit, library) {
  const form = credit.media_type === "movie" ? "movie" : "series";
  const titles = titlesOf(credit);
  const year = yearOf(credit);

  return library.some((ticket) => {
    if (ticket?.form !== form) return false;
    if (Number.isSafeInteger(ticket.tmdbId) && ticket.tmdbId > 0) return ticket.tmdbId === credit.id;
    // Старі квитки можуть мати тільки назву та рік.
    return (!ticket.year || !year || ticket.year === year) &&
      [ticket.title, ticket.original].some((title) => titles.includes(normalize(title)));
  });
}

function formatTitles(suggestions) {
  return Array.from(suggestions, (item, index) => {
    const year = yearOf(item);
    return `${index + 1}. «${titleOf(item)}»${year ? ` (${year})` : ""}`;
  });
}

export async function outsideRecommendations(candidates, format, library, key) {
  const searches = candidates.slice(0, 6)
    .filter((candidate) => typeof candidate?.title === "string" && normalize(candidate.title) &&
      /^\d{4}$/.test(String(candidate.year)))
    .map(async (candidate) => {
      const query = candidate.title.trim().slice(0, 160);
      const { results } = await tmdb("/search/multi", key, { query });
      const matches = (item) => matchesFormat(item, format) &&
        titlesOf(item).includes(normalize(query)) && yearOf(item) === String(candidate.year);
      const localized = results.find(matches);
      if (localized || !results.length) return localized;

      // TMDB може знайти міжнародну назву, навіть коли повертає українську.
      const english = await tmdb("/search/multi", key, { query, language: "en-US" });
      const match = english.results.find(matches);
      if (!match) return undefined;
      return results.find((item) => item.media_type === match.media_type && item.id === match.id) || match;
    });

  const suggestions = new Map();
  for (const item of await Promise.all(searches)) {
    if (!item || isInLibrary(item, library)) continue;
    suggestions.set(`${item.media_type}:${item.id}`, item);
    if (suggestions.size === 3) break;
  }
  if (!suggestions.size) return "Серед підібраних варіантів немає підтверджених тайтлів поза цією касою.";

  return ["Поза цією касою · за даними TMDB", ...formatTitles(suggestions.values())].join("\n");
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
    .filter((credit) => matchesFormat(credit, format) && titleOf(credit) &&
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

  return [`${location} · ${actor.name} · за даними TMDB`, ...formatTitles(suggestions.values())].join("\n");
}
