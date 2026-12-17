import assert from "node:assert/strict";
import test from "node:test";
import { recommend } from "../api/recommend.js";

const settings = { OPENROUTER_API_KEY: "test-secret", VITE_FB_API_KEY: "test-firebase" };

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
      queue: [{ title: "Віднесені привидами", year: "2001", category: "АНІМЕ-ФІЛЬМ", genres: ["фентезі"] }],
    });
    return Response.json({ choices: [{ message: { content: "Віднесені привидами" } }] });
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
  assert.deepEqual(await response.json(), { answer: "Віднесені привидами" });
});
