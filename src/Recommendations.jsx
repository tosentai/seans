import { useEffect, useRef, useState } from "react";

const errors = {
  auth: "Сеанс входу завершився. Увійдіть знову.",
  config: "Кінопомічника ще не налаштовано.",
  input: "Введіть запит довжиною до 500 символів.",
  limit: "OpenRouter тимчасово обмежив запити. Спробуйте трохи згодом.",
  timeout: "Кінопомічник відповідає надто довго. Спробуйте ще раз.",
};

export default function Recommendations({ user, items, categoryLabel }) {
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const activeRequest = useRef(null);

  useEffect(() => () => activeRequest.current?.abort(), []);

  async function ask(event) {
    event.preventDefault();
    if (!question.trim() || activeRequest.current) return;

    const controller = new AbortController();
    activeRequest.current = controller;
    setPending(true);
    setAnswer("");
    setError("");

    try {
      const token = await user.getIdToken();
      const tickets = items.filter((item) => !item.watched).slice(0, 75).map((item) => ({
        title: item.title?.slice(0, 160),
        year: item.year,
        category: categoryLabel(item.form, item.style),
        genres: item.genres.slice(0, 3),
      }));
      const library = items.map(({ tmdbId, form, watched, title, original, year }) =>
        tmdbId ? { tmdbId, form, watched } : { form, watched, title, original, year }
      );
      const response = await fetch("/api/recommend", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ question: question.trim(), tickets, library }),
        signal: controller.signal,
      });
      const result = await response.json();
      if (!response.ok || !result.answer) throw new Error(result.error);
      setAnswer(result.answer);
    } catch (error) {
      if (!controller.signal.aborted) {
        setError(errors[error.message] || "Кінопомічник зараз недоступний. Спробуйте ще раз.");
      }
    } finally {
      activeRequest.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <details className="sns-recommend">
      <summary>ШІ-кінопомічник</summary>
      <form onSubmit={ask} aria-busy={pending}>
        <label className="sns-plabel" htmlFor="sns-recommend-question">Що хочете подивитися?</label>
        <div className="sns-slot">
          <input
            id="sns-recommend-question"
            className="sns-input"
            placeholder="Наприклад, фільми з Джонні Деппом поза моєю касою"
            maxLength={500}
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            required
          />
          <button className="sns-btn" type="submit" disabled={pending || !question.trim()}>
            {pending ? "Підбираю…" : "Порадь"}
          </button>
        </div>
        <p className="sns-recommend-hint">
          Запит і дані до 75 квитків із черги цієї каси передаються OpenRouter.
        </p>
      </form>
      <div role="status">
        {answer && <p className="sns-recommend-answer">{answer}</p>}
      </div>
      {error && <p className="sns-msg" role="alert">{error}</p>}
    </details>
  );
}
