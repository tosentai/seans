import assert from "node:assert/strict";
import test from "node:test";
import { recommend } from "../api/recommend.js";

const settings = {
  OPENROUTER_API_KEY: "test-secret",
  VITE_FB_API_KEY: "test-firebase",
  VITE_TMDB_KEY: "test-tmdb",
};

function modelResponse(result) {
  return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
}

function request(body, authorization = "Bearer firebase-token") {
  return new Request("http://localhost/api/recommend", {
    method: "POST",
    headers: { authorization },
    body: JSON.stringify(body),
  });
}

test("rejects unauthenticated or invalid requests before contacting providers", async (context) => {
  const fetch = context.mock.method(globalThis, "fetch", () => {
    throw new Error("Unexpected network request");
  });

  const missingToken = await recommend(request({}, ""), settings);
  const invalidQuestion = await recommend(request({ question: " ", tickets: [] }), settings);

  assert.equal(missingToken.status, 401);
  assert.equal(invalidQuestion.status, 400);
  assert.equal(fetch.mock.callCount(), 0);
});

test("does not call OpenRouter when Firebase rejects the token", async (context) => {
  const fetch = context.mock.method(globalThis, "fetch", () => Response.json({}, { status: 400 }));

  const response = await recommend(request({ question: "Що подивитися?", tickets: [] }), settings);

  assert.equal(response.status, 401);
  assert.equal(fetch.mock.callCount(), 1);
  assert.match(fetch.mock.calls[0].arguments[0], /identitytoolkit\.googleapis\.com/);
});

test("sends only recommendation fields to OpenRouter and returns its answer", async (context) => {
  context.mock.method(globalThis, "fetch", (url, options) => {
    if (url.includes("identitytoolkit.googleapis.com")) {
      assert.deepEqual(JSON.parse(options.body), { idToken: "firebase-token" });
      return Response.json({ users: [{ localId: "user" }] });
    }

    assert.equal(url, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal(options.headers.Authorization, "Bearer test-secret");
    const payload = JSON.parse(options.body);
    assert.equal(payload.model, "nvidia/nemotron-3.5-lightning:free");
    assert.deepEqual(JSON.parse(payload.messages[1].content), {
      question: "Що подивитися?",
      queue: [{ id: 1, title: "Віднесені привидами", year: "2001", category: "АНІМЕ-ФІЛЬМ", genres: ["фентезі"] }],
    });
    return modelResponse({ person: null, scope: "inside", format: null, picks: [2, 1, 1] });
  });

  const response = await recommend(request({
    question: "Що подивитися?",
    tickets: [{
      title: "Віднесені привидами",
      year: "2001",
      category: "АНІМЕ-ФІЛЬМ",
      genres: ["фентезі"],
      note: "Особиста нотатка",
    }],
  }), settings);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { answer: "У черзі цієї каси\n1. «Віднесені привидами» (2001)" });
});

test("uses TMDB cast and excludes watched and legacy tickets for an actor request outside the library", async (context) => {
  context.mock.method(globalThis, "fetch", (url, options) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "identitytoolkit.googleapis.com") {
      return Response.json({ users: [{ localId: "user" }] });
    }
    if (hostname === "openrouter.ai") {
      const payload = JSON.parse(options.body);
      const { question, explicitScope } = JSON.parse(payload.messages[1].content);
      if (question.includes("немає в моїй касі")) assert.equal(explicitScope, "outside");
      else assert.equal(explicitScope, undefined);
      return modelResponse({
        person: "Johnny Depp",
        scope: explicitScope ? "inside" : "outside",
        format: null,
        answer: "Форрест Гамп",
      });
    }
    assert.equal(hostname, "api.themoviedb.org");
    assert.equal(searchParams.get("api_key"), "test-tmdb");
    if (pathname === "/3/search/person") {
      assert.equal(searchParams.get("query"), "Johnny Depp");
      return Response.json({ results: [{ id: 85, name: "Джонні Депп", original_name: "Johnny Depp" }] });
    }
    assert.equal(pathname, "/3/person/85/combined_credits");
    return Response.json({
      cast: [
        { id: 22, media_type: "movie", title: "Прокляття «Чорної перлини»", vote_count: 10 },
        { id: 162, media_type: "movie", title: "Едвард Руки-ножиці", vote_count: 9 },
        { id: 118, media_type: "movie", title: "Чарлі і шоколадна фабрика", release_date: "2005-07-01" },
      ],
      crew: [{ id: 13, media_type: "movie", title: "Форрест Гамп" }],
    });
  });

  for (const question of [
    "шо глянути з деппом? хочу щось нове для списку",
    "підскажи шо подивитись з джоні депом, з того шо немає в моїй касі",
  ]) {
    const response = await recommend(request({
      question,
      tickets: [{ title: "Форрест Гамп" }],
      library: [
        { tmdbId: 22, form: "movie", watched: true },
        { title: "Едвард Руки ножиці", form: "movie" },
        { tmdbId: 118, form: "series" },
      ],
    }), settings);

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      answer: "Поза цією касою · Джонні Депп · за даними TMDB\n1. «Чарлі і шоколадна фабрика» (2005)",
    });
  }
});

test("reports no confirmed actor match in the queue instead of repeating the model's guess", async (context) => {
  context.mock.method(globalThis, "fetch", (url) => {
    if (url.includes("identitytoolkit.googleapis.com")) {
      return Response.json({ users: [{ localId: "user" }] });
    }
    if (url.includes("openrouter.ai")) {
      return modelResponse({ person: "Johnny Depp", scope: "inside", format: null, answer: "Дюна" });
    }
    if (url.includes("/search/person")) {
      return Response.json({ results: [{ id: 85, name: "Johnny Depp" }] });
    }
    return Response.json({ cast: [{ id: 22, media_type: "movie", title: "Пірати Карибського моря" }] });
  });

  const response = await recommend(request({
    question: "з того шо вже зберіг, є шось із деппом на вечір?",
    tickets: [{ title: "Дюна" }],
    library: [{ tmdbId: 438631, form: "movie" }, { tmdbId: 22, form: "movie", watched: true }],
  }), settings);

  assert.equal(response.status, 200);
  assert.match((await response.json()).answer, /У черзі цієї каси немає підтверджених/);
});

test("checks ordinary suggestions against the whole library when asked for something new", async (context) => {
  context.mock.method(globalThis, "fetch", (url) => {
    const { hostname, pathname, searchParams } = new URL(url);
    if (hostname === "identitytoolkit.googleapis.com") {
      return Response.json({ users: [{ localId: "user" }] });
    }
    if (hostname === "openrouter.ai") {
      return modelResponse({
        scope: "outside",
        person: null,
        format: "movie",
        candidates: [
          { title: "Paddington", year: 2014 },
          { title: "Kiki's Delivery Service", year: 1989 },
          { title: "Imaginary Film", year: 2022 },
        ],
      });
    }
    assert.equal(pathname, "/3/search/multi");
    const title = searchParams.get("query");
    if (title === "Paddington") {
      return Response.json({
        results: [{ id: 116149, media_type: "movie", title: "Пригоди Паддінгтона",
          original_title: "Paddington", release_date: "2014-11-24" }],
      });
    }
    if (title === "Kiki's Delivery Service") {
      const displayTitle = searchParams.get("language") === "en-US" ? title : "Відьмина служба доставки";
      return Response.json({
        results: [{ id: 16859, media_type: "movie", title: displayTitle,
          release_date: "1989-07-29" }],
      });
    }
    return Response.json({ results: [] });
  });

  const response = await recommend(request({
    question: "шо глянути легкого? хочу новий фільм до добірки",
    tickets: [],
    library: [{ tmdbId: 116149, form: "movie", watched: true }],
  }), settings);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    answer: "Поза цією касою · за даними TMDB\n1. «Відьмина служба доставки» (1989)",
  });
});
