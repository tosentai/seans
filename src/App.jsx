import { useState, useEffect, useMemo, useRef } from "react";
import { onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import {
  collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, getDoc, addDoc, arrayUnion,
} from "firebase/firestore";
import { auth, db, googleProvider } from "./firebase";
import Recommendations from "./Recommendations";

/* Квиток описують дві незалежні характеристики:
   form  — фільм чи серіал
   style — класика, дорама чи аніме
   Разом вони дають шість категорій, але фільтрувати можна й по одній осі. */
const FORMS = [
  ["movie", "фільми", "фільм"],
  ["series", "серіали", "серіал"],
];
const STYLES = [
  ["classic", "класика", "класика"],
  ["drama", "дорами", "дорама"],
  ["anime", "аніме", "аніме"],
];

const CAT_LABEL = {
  "movie:classic": "ФІЛЬМ",
  "series:classic": "СЕРІАЛ",
  "movie:drama": "ДОРАМА-ФІЛЬМ",
  "series:drama": "ДОРАМА",
  "movie:anime": "АНІМЕ-ФІЛЬМ",
  "series:anime": "АНІМЕ-СЕРІАЛ",
};

const catLabel = (form, style) => CAT_LABEL[`${form}:${style}`] || "ФІЛЬМ";

function parseImdb(input) {
  const m = String(input || "").match(/tt\d{6,10}/i);
  return m ? m[0].toLowerCase() : null;
}

/* Старі квитки знають лише kind: movie | series | anime.
   Читаємо їх як є — переписувати базу не треба. */
function readItem(d) {
  const form =
    d.form ||
    (d.kind === "series"
      ? "series"
      : d.kind === "anime" && /сезон/i.test(d.runtime || "")
      ? "series"
      : "movie");
  const style = d.style || (d.kind === "anime" ? "anime" : "classic");
  const prog = d.progress && typeof d.progress === "object" ? d.progress : {};
  return {
    ...d,
    form,
    style,
    genres: Array.isArray(d.genres) ? d.genres : [],
    plot: d.plot || "",
    note: d.note || "",
    quotes: Array.isArray(d.quotes) ? d.quotes : [],
    // оцінки тепер у кожного свої; d.rating — стара спільна, її не втрачаємо
    ratings: d.ratings && typeof d.ratings === "object" ? d.ratings : {},
    rating: Number(d.rating) || 0,
    seasons: Array.isArray(d.seasons) ? d.seasons : [],
    totalEps: Number(d.totalEps) || 0,
    /* TMDB тримає сюжетні арки в тому ж полі, що й справжні сезони: в Ураганних
       хронік це 20 «сезонів» на 500 суцільно пронумерованих серій. Для аніме
       рахуємо підряд, для решти — за сезонами; перемикається на звороті. */
    progress: {
      s: prog.s || 1,
      e: prog.e || 0,
      // якщо серію вже проставили за сезонами, не перечитуємо це число як суцільне
      flat: typeof prog.flat === "boolean" ? prog.flat : style === "anime" && !prog.e,
    },
  };
}

/* ---------- дані про тайтл ----------
   TMDB — пошук за назвою, українські назви, описи й жанри, розбивка на сезони.
   OMDb лишається рівно заради однієї цифри: рейтингу IMDb, якого TMDB не віддає.
   Обидва ключі — у .env поруч із package.json. */
const TMDB_KEY = import.meta.env.VITE_TMDB_KEY;
const OMDB_KEY = import.meta.env.VITE_OMDB_KEY;

const GENRES = {
  Action: "екшн", Adventure: "пригоди", Animation: "анімація", Biography: "біографія",
  Comedy: "комедія", Crime: "кримінал", Documentary: "документальний", Drama: "драма",
  Family: "сімейний", Fantasy: "фентезі", History: "історія", Horror: "жахи",
  Music: "музика", Musical: "мюзикл", Mystery: "містика", Romance: "мелодрама",
  "Sci-Fi": "фантастика", Sport: "спорт", Thriller: "трилер", War: "війна", Western: "вестерн",
};

const tmdb = async (path, params = {}) => {
  if (!TMDB_KEY) throw new Error("no key");
  const q = new URLSearchParams({ api_key: TMDB_KEY, language: "uk-UA", ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${q}`);
  if (!res.ok) throw new Error("tmdb");
  return res.json();
};

/* українські розкладки дають різні апострофи, а TMDB розуміє не всі:
   «твоє імʼя» через U+02BC не знаходить нічого, через U+0027 — знаходить */
const normQuery = (s) => s.replace(/[ʼ‘’´`]/g, "'").trim();

/* пошук за назвою — однойменних тайтлів завжди кілька, тому віддаємо список */
async function search(query) {
  const d = await tmdb("/search/multi", { query: normQuery(query), include_adult: "false" });
  return (d.results || [])
    .filter((x) => x.media_type === "movie" || x.media_type === "tv")
    .slice(0, 6)
    .map((x) => ({
      tmdbId: x.id,
      tv: x.media_type === "tv",
      title: x.title || x.name || "Без назви",
      original: x.original_title || x.original_name || "",
      year: (x.release_date || x.first_air_date || "").slice(0, 4),
    }));
}

/* старий шлях: вставлене посилання з IMDb */
async function byImdb(tt) {
  const d = await tmdb(`/find/${tt}`, { external_source: "imdb_id" });
  const m = (d.movie_results || [])[0];
  const t = (d.tv_results || [])[0];
  if (m) return { tmdbId: m.id, tv: false };
  if (t) return { tmdbId: t.id, tv: true };
  throw new Error("not found");
}

/* рейтинг IMDb TMDB не віддає — по нього окремий запит до OMDb */
async function imdbRating(tt) {
  if (!OMDB_KEY || !tt) return null;
  try {
    const res = await fetch(`https://www.omdbapi.com/?i=${tt}&apikey=${OMDB_KEY}`);
    const d = await res.json();
    return d.imdbRating && d.imdbRating !== "N/A" ? Number(d.imdbRating) : null;
  } catch {
    return null;
  }
}

/* Аніме — мальоване з Японії чи Китаю; дорама — ігрове зі Східної Азії.
   Автовизначення інколи промахнеться, тож категорію можна виправити руками
   на звороті квитка. */
const ANIME_LAND = ["JP", "CN"];
const DRAMA_LAND = ["KR", "JP", "CN", "TW", "TH", "HK"];

function detectCat(d, tv) {
  const drawn = (d.genres || []).some((g) => g.id === 16);
  const land = [
    ...(d.origin_country || []),
    ...(d.production_countries || []).map((x) => x.iso_3166_1),
  ];
  const style = drawn
    ? land.some((c) => ANIME_LAND.includes(c))
      ? "anime"
      : "classic"
    : land.some((c) => DRAMA_LAND.includes(c))
    ? "drama"
    : "classic";
  return { form: tv ? "series" : "movie", style };
}

async function lookup({ tmdbId, tv }) {
  const path = `${tv ? "/tv" : "/movie"}/${tmdbId}`;
  let d = await tmdb(path, { append_to_response: "external_ids" });

  // українського опису може не бути — тоді підставляємо англійський
  if (!d.overview) {
    const en = await tmdb(path, { language: "en-US" }).catch(() => null);
    if (en?.overview) d = { ...d, overview: en.overview };
  }

  const tt = d.external_ids?.imdb_id || "";
  const title = d.title || d.name || "Без назви";
  const original = d.original_title || d.original_name || "";

  return {
    id: tt || `tmdb${tmdbId}`,
    tmdbId,
    title,
    original: original && original !== title ? original : "",
    year: (d.release_date || d.first_air_date || "").slice(0, 4),
    ...detectCat(d, tv),
    genres: (d.genres || []).slice(0, 3).map((g) => GENRES[g.name] || g.name.toLowerCase()),
    imdb: await imdbRating(tt),
    runtime: tv
      ? `${d.number_of_seasons || 1} сезон(ів)`
      : d.runtime
      ? `${d.runtime} хв`
      : "",
    // розбивка по сезонах для лічильника серій; нульовий сезон — це спецвипуски
    seasons: tv
      ? (d.seasons || [])
          .filter((s) => s.season_number > 0 && s.episode_count > 0)
          .map((s) => ({ n: s.season_number, eps: s.episode_count, name: s.name || "" }))
      : [],
    totalEps: tv ? d.number_of_episodes || 0 : 0,
    plot: d.overview || "",
  };
}

const CSS = `
@import url('https://fonts.googleapis.com/css2?family=Oswald:wght@300;400;500;600&family=IBM+Plex+Mono:wght@400;500&family=IBM+Plex+Sans:wght@400;500;600&display=swap');

html,body,#root{margin:0; padding:0; background:#17101F; overflow-x:hidden;}

.sns { --hall:#17101F; --hall2:#211730; --line:#33244A;
  --marquee:#F5B942; --stub:#EFE7D6; --ink:#2A1E1A; --stamp:#B23A2E;
  --pad-x:clamp(12px, 3.5vw, 22px);
  background:var(--hall); color:var(--stub); min-height:100dvh;
  padding:clamp(18px, 4.5vw, 36px) var(--pad-x) calc(56px + env(safe-area-inset-bottom, 0px));
  font-family:'IBM Plex Sans',system-ui,sans-serif; -webkit-font-smoothing:antialiased;
  text-size-adjust:100%; -webkit-text-size-adjust:100%; }
.sns, .sns *{box-sizing:border-box;}
.sns :focus-visible{outline:2px solid var(--marquee); outline-offset:2px;}
.sns-wrap{max-width:1160px; margin:0 auto;}

/* ---- шапка-маркіза ---- */
.sns-head{border:1px solid var(--line); background:var(--hall2); border-radius:3px;
  padding:clamp(22px, 4.2vw, 30px) clamp(16px, 3.6vw, 28px) clamp(18px, 3.6vw, 26px); position:relative;}
.sns-bulbs{position:absolute; top:-6px; left:clamp(12px,4vw,20px); right:clamp(12px,4vw,20px); display:flex; justify-content:space-between;}
.sns-bulb{width:11px; height:11px; border-radius:50%; background:var(--marquee); box-shadow:0 0 13px 1px rgba(245,185,66,.55); animation:sns-glow 3.4s ease-in-out infinite;}
@keyframes sns-glow{0%,100%{opacity:.35}50%{opacity:1}}
.sns-title{font-family:'Oswald',Arial Narrow,sans-serif; font-weight:500; font-size:clamp(34px, 9vw, 56px);
  letter-spacing:clamp(.13em, 1.2vw, .22em); margin:0; line-height:1; color:var(--stub);}
.sns-sub{font-family:'IBM Plex Mono',monospace; font-size:clamp(11.5px, 2.8vw, 13px); letter-spacing:.12em;
  text-transform:uppercase; color:#9A88B5; margin:12px 0 0; line-height:1.5;}
.sns-tally{font-family:'IBM Plex Mono',monospace; font-size:13px; line-height:1.75; letter-spacing:.1em; color:#9A88B5; text-align:right; white-space:nowrap;}
.sns-tally b{color:var(--marquee); font-weight:500;}
.sns-headrow{display:flex; justify-content:space-between; align-items:flex-end; gap:16px; flex-wrap:wrap;}

/* ---- приймальна щілина ---- */
.sns-slot{display:flex; gap:10px; margin-top:clamp(18px, 3.5vw, 26px);}
.sns-input{flex:1; min-width:0; background:#150E1C; border:1px solid var(--line); border-radius:2px;
  color:var(--stub); font-family:'IBM Plex Mono',monospace; font-size:16px; padding:16px 18px;}
.sns-input::placeholder{color:#6B5C82;}
.sns-btn{background:var(--marquee); color:#221704; border:none; border-radius:2px; cursor:pointer;
  font-family:'Oswald',sans-serif; font-size:17px; letter-spacing:.11em; text-transform:uppercase;
  padding:0 28px; min-height:52px; white-space:nowrap;}
.sns-btn:hover{background:#FFC85C;}
.sns-btn:disabled{opacity:.45; cursor:default;}
.sns-msg{font-size:14.5px; color:#E3A0A0; margin:10px 0 0; line-height:1.45;}
.sns-recommend{margin-top:18px; border-top:1px solid var(--line); padding-top:14px;}
.sns-recommend summary{color:var(--marquee); cursor:pointer; width:fit-content; padding:4px 0;}
.sns-recommend form{margin-top:12px;}
.sns-recommend .sns-slot{margin-top:8px;}
.sns-recommend-hint{color:#9A88B5; font-size:13px; margin:8px 0 0;}
.sns-recommend-answer{white-space:pre-wrap; overflow-wrap:anywhere; line-height:1.55; margin:14px 0 0;}

/* ---- фільтри ---- */
.sns-tabs{display:flex; align-items:flex-end; gap:30px; border-bottom:1px solid var(--line); margin:clamp(22px, 4vw, 30px) 0 0;}
.sns-tab{background:none; border:none; cursor:pointer; padding:0 0 14px; color:#9A88B5;
  font-family:'Oswald',sans-serif; font-size:19px; letter-spacing:.14em; text-transform:uppercase; border-bottom:2px solid transparent; margin-bottom:-1px;}
.sns-tab[data-on="1"]{color:var(--marquee); border-bottom-color:var(--marquee);}
.sns-tools{display:flex; gap:9px; align-items:center; margin:18px 0 26px; flex-wrap:wrap;}
.sns-chip{background:none; border:1px solid var(--line); border-radius:2px; color:#9A88B5; cursor:pointer;
  font-family:'IBM Plex Mono',monospace; font-size:12.5px; letter-spacing:.1em; padding:8px 14px; text-transform:uppercase;}
.sns-chip[data-on="1"]{color:var(--hall); background:var(--stub); border-color:var(--stub);}
.sns-search{margin-left:auto; background:#150E1C; border:1px solid var(--line); border-radius:2px; color:var(--stub);
  font-family:'IBM Plex Sans',sans-serif; font-size:16px; padding:9px 14px; width:220px; max-width:100%;}
.sns-search::placeholder{color:#6B5C82;}

/* ---- перемикач вигляду (на панелі вкладок) ---- */
.sns-view{margin:0 0 11px auto; flex:none; display:flex; align-items:center; gap:8px;
  background:none; border:1px solid var(--line); border-radius:2px; color:#9A88B5; cursor:pointer;
  font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.11em; text-transform:uppercase;
  padding:7px 12px;}
.sns-view:hover{color:var(--marquee); border-color:var(--marquee);}
.sns-view[data-on="1"]{color:var(--marquee); border-color:rgba(245,185,66,.45);}
.sns-view i{display:flex; flex-direction:column; gap:2px; width:13px; flex:none;}
.sns-view i::before,.sns-view i::after{content:''; display:block; height:2px; background:currentColor; border-radius:1px;}
.sns-view i::before{opacity:.9;} .sns-view i::after{opacity:.55;}
.sns-view[data-on="1"] i{gap:1px;}
.sns-view[data-on="1"] i::before,.sns-view[data-on="1"] i::after{height:1.5px; opacity:.85;}

/* ---- квиток ---- */
.sns-ticket{display:flex; background:var(--stub); color:var(--ink); border-radius:3px; margin-bottom:0; position:relative; overflow:hidden;
  background-image:repeating-linear-gradient(0deg, rgba(42,30,26,.035) 0 1px, transparent 1px 3px);
  animation:sns-print .42s cubic-bezier(.2,.8,.3,1) both;}
@keyframes sns-print{from{opacity:0; transform:translateY(-14px) scaleY(.9); transform-origin:top}to{opacity:1; transform:none}}
.sns-ticket[data-seen="1"]{background:#DDD5C6; color:#6E625B;}
.sns-stub{width:82px; flex:none; border-right:2px dashed rgba(42,30,26,.3); display:flex; flex-direction:column;
  align-items:center; justify-content:space-between; padding:18px 0; position:relative;}
.sns-stub::before,.sns-stub::after{content:''; position:absolute; right:-8px; width:16px; height:16px; border-radius:50%; background:var(--hall);}
.sns-stub::before{top:-8px;} .sns-stub::after{bottom:-8px;}
.sns-serial{font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.08em; writing-mode:vertical-rl; transform:rotate(180deg); opacity:.6;}
.sns-hole{width:18px; height:18px; border-radius:50%; border:1.5px solid rgba(42,30,26,.35); flex:none;}
.sns-ticket[data-seen="1"] .sns-hole{background:var(--hall); border-color:var(--hall);}
.sns-body{flex:1; min-width:0; padding:clamp(16px,4vw,20px) clamp(16px,4vw,22px) clamp(15px,3.5vw,18px) clamp(17px,4.5vw,24px); position:relative;
  display:flex; flex-direction:column;}
.sns-name{font-family:'Oswald',sans-serif; font-weight:500; font-size:clamp(21px, 5.4vw, 27px); line-height:1.18;
  margin:0; padding-right:34px; word-break:break-word; cursor:text;}
.sns-ticket[data-confirm="1"] .sns-name{padding-right:132px;}
.sns-orig{font-size:14px; color:rgba(42,30,26,.55); margin:3px 0 0;}
.sns-ticket[data-seen="1"] .sns-orig{color:rgba(110,98,91,.8);}
.sns-meta{font-family:'IBM Plex Mono',monospace; font-size:12px; letter-spacing:.09em; text-transform:uppercase;
  margin:14px 0 16px; opacity:.72; display:flex; flex-wrap:wrap; gap:7px 11px; align-items:center;}
.sns-meta span{white-space:nowrap;}
/* auto згори притискає лінію з діями до низу картки: у рядку квитки однакової
   висоти, тож кнопки стають на одну лінію замість того щоб висіти посередині */
.sns-rule{border:none; border-top:1px dashed rgba(42,30,26,.25); margin:auto 0 13px;}
.sns-acts{display:flex; align-items:center; gap:12px 16px; flex-wrap:wrap;}
.sns-act{background:none; border:1px solid rgba(42,30,26,.35); border-radius:2px; color:inherit; cursor:pointer;
  font-family:'Oswald',sans-serif; font-size:14.5px; letter-spacing:.1em; text-transform:uppercase; padding:9px 16px;}
.sns-act:hover{background:rgba(42,30,26,.08);}
.sns-act[data-key="1"]{background:var(--ink); color:var(--stub); border-color:var(--ink);}
.sns-act[data-key="1"]:hover{background:#3D2C26;}
.sns-stars{display:flex; gap:2px; margin-right:auto;}
.sns-star{background:none; border:none; cursor:pointer; padding:2px 3px; font-size:21px; line-height:1; color:rgba(42,30,26,.25);}
.sns-star[data-on="1"]{color:var(--stamp);}
.sns-del{position:absolute; top:8px; right:9px; background:none; border:none; cursor:pointer; color:rgba(42,30,26,.35);
  font-family:'IBM Plex Mono',monospace; font-size:13px; padding:8px 10px; line-height:1;}
.sns-del:hover{color:var(--stamp);}
.sns-stamp{position:absolute; right:18px; bottom:16px; border:2px solid var(--stamp); color:var(--stamp); border-radius:2px;
  font-family:'Oswald',sans-serif; font-size:16px; letter-spacing:.14em; padding:4px 12px; transform:rotate(-7deg); opacity:.8;
  pointer-events:none; animation:sns-hit .3s cubic-bezier(.2,.9,.3,1) both;}
@keyframes sns-hit{from{transform:rotate(-7deg) scale(1.7); opacity:0}to{transform:rotate(-7deg) scale(1); opacity:.8}}
.sns-edit{font-family:'Oswald',sans-serif; font-size:clamp(20px, 5.2vw, 26px); width:100%; background:transparent; border:none;
  border-bottom:1px dashed rgba(42,30,26,.5); color:var(--ink); padding:0 0 3px;}

/* ---- стани ---- */
.sns-empty{border:1px dashed var(--line); border-radius:3px; padding:clamp(38px,8vw,58px) clamp(18px,5vw,28px); text-align:center; color:#9A88B5;}
.sns-empty p{margin:0 0 10px; font-family:'Oswald',sans-serif; font-size:clamp(19px,5vw,24px); letter-spacing:.1em; text-transform:uppercase; color:#C6B6DD;}
.sns-empty small{font-size:14.5px; line-height:1.65; display:block; max-width:400px; margin:0 auto;}
.sns-ghost{height:120px; border-radius:3px; margin-bottom:12px; background:linear-gradient(90deg,#2B2038,#3A2C4D,#2B2038);
  background-size:200% 100%; animation:sns-shim 1.1s linear infinite; display:flex; align-items:center; justify-content:center;
  font-family:'IBM Plex Mono',monospace; font-size:13px; letter-spacing:.16em; color:#B9A6D4; text-transform:uppercase;}
@keyframes sns-shim{from{background-position:100% 0}to{background-position:-100% 0}}

/* ---- спільна каса ---- */
.sns-panel{border-top:1px dashed var(--line); margin-top:22px; padding-top:20px;}
.sns-plabel{font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.12em; text-transform:uppercase;
  color:#9A88B5; margin:0 0 8px;}
.sns-row{display:flex; gap:10px; align-items:stretch; margin-bottom:18px;}
.sns-row code{flex:1; min-width:0; background:#150E1C; border:1px solid var(--line); border-radius:2px; color:var(--marquee);
  font-family:'IBM Plex Mono',monospace; font-size:14px; padding:13px 16px; overflow:auto; white-space:nowrap;
  -webkit-overflow-scrolling:touch;}
.sns-pbtn{background:none; border:1px solid var(--line); border-radius:2px; color:var(--stub); cursor:pointer;
  font-family:'Oswald',sans-serif; font-size:14px; letter-spacing:.1em; text-transform:uppercase; padding:12px 18px; white-space:nowrap;}
.sns-pbtn:hover{border-color:var(--marquee); color:var(--marquee);}
.sns-hint{font-size:13px; line-height:1.6; color:#6B5C82; margin:0;}
.sns-sep{color:#4A3B60; margin:0 7px;}

/* ---- вхід ---- */
.sns-gate{max-width:480px; margin:clamp(6vh, 10vh, 13vh) auto 0; text-align:center;}
.sns-gate .sns-title{font-size:clamp(40px, 12vw, 68px);}
.sns-gate .sns-sub{margin-top:12px;}
.sns-gate p.sns-lead{color:#9A88B5; font-size:clamp(14.5px, 3.6vw, 15.5px); line-height:1.65; margin:24px 0 30px;}
.sns-gbtn{padding:17px 32px; width:100%; max-width:320px;}
.sns-out{background:none; border:none; cursor:pointer; color:#6B5C82; font-family:'IBM Plex Mono',monospace;
  font-size:12px; letter-spacing:.12em; text-transform:uppercase; padding:6px 0 0; text-decoration:underline;}
.sns-out:hover{color:var(--marquee);}

/* ---- сітка квитків ----
   квитки в рядку тягнуться до однієї висоти, інакше під нижчим зяє провал;
   розгорнутий квиток займає рядок цілком, щоб сусід не роздувався разом із ним */
.sns-list{display:grid; gap:14px;}
@media (min-width:900px){ .sns-list{grid-template-columns:1fr 1fr;} }
@media (min-width:1080px){ .sns-list[data-dense="1"]{grid-template-columns:repeat(3,1fr);} }

/* ---- щільний режим ---- */
.sns-list[data-dense="1"]{gap:8px;}
.sns-list[data-dense="1"] .sns-stub,
.sns-list[data-dense="1"] .sns-rule,
.sns-list[data-dense="1"] .sns-orig,
.sns-list[data-dense="1"] .sns-stamp,
.sns-list[data-dense="1"] .sns-genre{display:none;}
.sns-list[data-dense="1"] .sns-body{padding:10px 14px 11px;}
.sns-list[data-dense="1"] .sns-name{font-size:17.5px; padding-right:30px;}
.sns-list[data-dense="1"] .sns-meta{margin:5px 0 0; font-size:11px; gap:4px 9px;}
.sns-list[data-dense="1"] .sns-acts{margin-top:auto; padding-top:9px; gap:8px 10px;}
.sns-list[data-dense="1"] .sns-act{font-size:12.5px; padding:6px 11px; letter-spacing:.06em;}
.sns-list[data-dense="1"] .sns-star{font-size:16px; padding:1px 2px;}
.sns-list[data-dense="1"] .sns-del{font-size:12px; padding:6px 8px;}
.sns-list[data-dense="1"] .sns-edit{font-size:17.5px;}
.sns-list[data-dense="1"] .sns-ticket{animation-duration:.2s;}
.sns-list[data-dense="1"] .sns-ticket[data-confirm="1"] .sns-name{padding-right:0; padding-top:24px;}

/* ---- планшет ---- */
@media (max-width:760px){
  .sns-tabs{gap:22px;}
  .sns-tab{font-size:18px;}
}

/* ---- телефон ---- */
@media (max-width:620px){
  .sns-headrow{flex-direction:column; align-items:stretch; gap:14px;}
  .sns-tally{text-align:left; white-space:normal; display:flex; flex-wrap:wrap; align-items:center; gap:2px 12px; line-height:1.4;}
  .sns-tally br{display:none;}
  .sns-out{padding:0;}
  .sns-sep{margin:0;}

  .sns-slot{flex-direction:column;}
  .sns-btn{padding:14px 20px;}

  .sns-tabs{gap:0;}
  .sns-tab{flex:1; text-align:center; font-size:17px; padding-bottom:12px;}
  .sns-view{margin-bottom:9px; padding:6px 10px; font-size:11px; gap:6px;}
  .sns-view span{display:none;}
  .sns-view i{width:14px;}
  .sns-tools{gap:8px; margin:16px 0 20px;}
  .sns-search{order:-1; width:100%; margin-left:0; padding:12px 14px;}
  .sns-chip{flex:1 1 auto; text-align:center;}

  .sns-ticket{flex-direction:column;}
  .sns-stub{width:100%; flex-direction:row; align-items:center; justify-content:space-between;
    border-right:none; border-bottom:2px dashed rgba(42,30,26,.3); padding:10px 16px;}
  .sns-stub::before,.sns-stub::after{top:auto; bottom:-8px;}
  .sns-stub::before{left:-8px; right:auto;} .sns-stub::after{right:-8px;}
  .sns-serial{writing-mode:horizontal-tb; transform:none;}
  .sns-hole{width:15px; height:15px;}
  .sns-stamp{position:static; display:inline-block; margin-top:12px; transform:rotate(-3deg); font-size:15px;}
  .sns-stars{margin-left:0;}
  .sns-ticket[data-confirm="1"] .sns-name{padding-right:0; padding-top:26px;}

  .sns-row{flex-direction:column;}
  .sns-row code{font-size:13px;}
  .sns-panel{margin-top:18px; padding-top:16px;}
}

/* ---- вузький телефон ---- */
@media (max-width:400px){
  .sns-bulb:nth-child(2n){display:none;}
  .sns-meta{font-size:11px; gap:6px 9px;}
  .sns-chip{font-size:11.5px; padding:8px 11px;}
  .sns-act{font-size:13.5px; padding:9px 13px;}
  .sns-serial{font-size:10.5px;}
}

/* ---- сенсорні екрани: більші зони натискання ---- */
@media (pointer:coarse){
  .sns-star{font-size:25px; padding:6px 4px;}
  .sns-act{padding:12px 16px;}
  .sns-del{padding:10px 12px; font-size:14px;}
  .sns-tab{padding-bottom:16px;}
  .sns-view{padding:9px 12px;}
  .sns-list[data-dense="1"] .sns-act{padding:9px 13px;}
  .sns-list[data-dense="1"] .sns-star{font-size:19px; padding:4px 3px;}
  .sns-list[data-dense="1"] .sns-del{padding:8px 10px;}
}

/* ---- телефон у горизонтальній орієнтації ---- */
@media (max-height:520px) and (orientation:landscape){
  .sns{padding-top:18px;}
  .sns-gate{margin-top:4vh;}
}

/* ---- перемикач кас ---- */
.sns-cash{display:flex; align-items:center; gap:8px; flex-wrap:wrap; margin:clamp(16px,3.2vw,22px) 0 0;}
.sns-cashlab{font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.12em; text-transform:uppercase; color:#6B5C82; margin-right:2px;}
.sns-cashbtn{background:none; border:1px solid var(--line); border-radius:2px; color:#9A88B5; cursor:pointer;
  font-family:'IBM Plex Sans',sans-serif; font-size:13.5px; padding:7px 13px; max-width:min(240px,60vw);
  overflow:hidden; text-overflow:ellipsis; white-space:nowrap;}
.sns-cashbtn:hover{color:var(--marquee); border-color:rgba(245,185,66,.45);}
.sns-cashbtn[data-on="1"]{color:var(--hall); background:var(--marquee); border-color:var(--marquee);}
.sns-cashadd{font-family:'IBM Plex Mono',monospace; font-size:16px; padding:7px 12px; line-height:1;}

/* ---- рядки керування касами в панелі ---- */
.sns-lrow{display:flex; gap:8px; align-items:center; margin-bottom:8px;}
.sns-lname{flex:1; min-width:0; background:#150E1C; border:1px solid var(--line); border-radius:2px; color:var(--stub);
  font-family:'IBM Plex Sans',sans-serif; font-size:15px; padding:10px 13px;}
.sns-lcode{font-family:'IBM Plex Mono',monospace; font-size:11px; color:#6B5C82; letter-spacing:.06em; flex:none;}
.sns-lx{background:none; border:1px solid var(--line); border-radius:2px; color:#6B5C82; cursor:pointer;
  font-family:'IBM Plex Mono',monospace; font-size:12px; padding:9px 11px; flex:none;}
.sns-lx:hover{color:var(--stamp); border-color:var(--stamp);}

/* ---- зворот квитка ---- */
/* На лицевому боці кнопка живе в ряду дій, а не в куті: у куті вона тіснила б
   назву на всю свою ширину, і довгі назви заїжджали б під неї. */
.sns-turn{margin-left:auto; background:none; border:none; cursor:pointer; white-space:nowrap;
  color:rgba(42,30,26,.45); font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.1em;
  text-transform:uppercase; padding:7px 2px 7px 10px; line-height:1;}
.sns-turn:hover{color:var(--ink);}
.sns-ticket[data-mark="1"] .sns-turn{color:var(--stamp);}

/* на звороті ✕ немає, тож там кут вільний */
.sns-turnback{position:absolute; top:8px; right:9px; background:none; border:none; cursor:pointer;
  color:rgba(42,30,26,.4); font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.1em;
  text-transform:uppercase; padding:8px 10px; line-height:1;}
.sns-turnback:hover{color:var(--ink);}

.sns-ticket[data-open="1"]{grid-column:1 / -1;}
.sns-back{animation:sns-flip .34s cubic-bezier(.2,.8,.3,1) both;}
@keyframes sns-flip{from{opacity:0; transform:perspective(900px) rotateY(-24deg); transform-origin:left center}to{opacity:1; transform:none}}
.sns-list[data-dense="1"] .sns-ticket[data-open="1"] .sns-body{padding:14px 16px 16px;}

.sns-sec{margin-top:18px;}
.sns-sec:first-of-type{margin-top:14px;}
.sns-slabel{font-family:'IBM Plex Mono',monospace; font-size:10.5px; letter-spacing:.14em; text-transform:uppercase;
  color:rgba(42,30,26,.5); margin:0 0 8px; display:block;}
.sns-brule{border:none; border-top:1px dashed rgba(42,30,26,.22); margin:18px 0 0;}

.sns-cats{display:flex; gap:6px; flex-wrap:wrap; margin-bottom:7px;}
.sns-cat{background:none; border:1px solid rgba(42,30,26,.3); border-radius:2px; color:rgba(42,30,26,.65); cursor:pointer;
  font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.08em; text-transform:uppercase; padding:7px 12px;}
.sns-cat:hover{border-color:var(--ink); color:var(--ink);}
.sns-cat[data-on="1"]{background:var(--ink); color:var(--stub); border-color:var(--ink);}

.sns-plot{font-size:14px; line-height:1.6; color:rgba(42,30,26,.72); margin:0;}
.sns-note{width:100%; min-height:82px; resize:vertical; background:rgba(42,30,26,.045);
  border:1px dashed rgba(42,30,26,.3); border-radius:2px; color:var(--ink);
  font-family:'IBM Plex Sans',sans-serif; font-size:14.5px; line-height:1.6; padding:11px 13px;}
.sns-note::placeholder{color:rgba(42,30,26,.38);}
.sns-note:focus{outline:none; border-style:solid; border-color:rgba(42,30,26,.5); background:rgba(42,30,26,.06);}

.sns-quote{position:relative; padding:0 26px 0 21px; margin:0 0 13px;}
.sns-quote p{margin:0; font-size:14.5px; line-height:1.55; font-style:italic;}
.sns-quote::before{content:'«'; position:absolute; left:0; top:1px; font-family:'IBM Plex Sans',sans-serif;
  font-size:19px; line-height:1.3; color:var(--stamp); opacity:.6;}
.sns-qmeta{font-family:'IBM Plex Mono',monospace; font-size:10.5px; letter-spacing:.08em; text-transform:uppercase;
  color:rgba(42,30,26,.45); margin:4px 0 0;}
.sns-qx{position:absolute; right:0; top:0; background:none; border:none; cursor:pointer; color:rgba(42,30,26,.28);
  font-family:'IBM Plex Mono',monospace; font-size:12px; padding:4px 6px; line-height:1;}
.sns-qx:hover{color:var(--stamp);}
.sns-qadd{display:flex; gap:7px;}
.sns-qin{flex:1; min-width:0; background:rgba(42,30,26,.045); border:1px dashed rgba(42,30,26,.3); border-radius:2px;
  color:var(--ink); font-family:'IBM Plex Sans',sans-serif; font-size:14.5px; padding:10px 12px;}
.sns-qin::placeholder{color:rgba(42,30,26,.38);}
.sns-qin:focus{outline:none; border-style:solid; border-color:rgba(42,30,26,.5);}
.sns-qbtn{background:var(--ink); color:var(--stub); border:none; border-radius:2px; cursor:pointer;
  font-family:'Oswald',sans-serif; font-size:13.5px; letter-spacing:.1em; text-transform:uppercase; padding:0 16px; flex:none;}
.sns-qbtn:hover{background:#3D2C26;}
.sns-qempty{font-size:13.5px; color:rgba(42,30,26,.45); margin:0 0 11px;}

/* лічильник на лицевому боці: скільки цитат і чи є нотатка */
.sns-mark{font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.08em; color:var(--stamp); opacity:.85;}

/* штамп лежить у правому нижньому куті — звільняємо під нього місце,
   щоб кнопка «повернути в чергу» не заповзала під нього */
.sns-ticket[data-seen="1"][data-open="0"] .sns-acts{padding-right:124px;}
.sns-list[data-dense="1"] .sns-ticket[data-seen="1"] .sns-acts{padding-right:0;}

/* ---- пошук за назвою ---- */
.sns-slotwrap{position:relative;}
.sns-res{position:absolute; left:0; right:0; top:calc(100% + 6px); z-index:20;
  background:#1C1327; border:1px solid var(--line); border-radius:3px; overflow:hidden;
  box-shadow:0 18px 44px rgba(0,0,0,.55);}
.sns-resitem{display:block; width:100%; text-align:left; background:none; border:none; cursor:pointer;
  padding:12px 16px; border-bottom:1px solid rgba(51,36,74,.7); color:var(--stub);}
.sns-resitem:last-child{border-bottom:none;}
.sns-resitem:hover,.sns-resitem:focus-visible{background:#241933;}
.sns-resname{display:block; font-family:'IBM Plex Sans',sans-serif; font-size:15.5px; line-height:1.3;}
.sns-resmeta{display:block; font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.08em;
  text-transform:uppercase; color:#9A88B5; margin-top:4px;}

/* ---- «що дивимось сьогодні» ---- */
.sns-dice{margin-left:auto; background:none; border:1px solid rgba(245,185,66,.45); border-radius:2px;
  color:var(--marquee); cursor:pointer; font-family:'Oswald',sans-serif; font-size:14px;
  letter-spacing:.12em; text-transform:uppercase; padding:8px 16px; white-space:nowrap;}
.sns-dice:hover{background:var(--marquee); color:var(--hall);}
.sns-ticket[data-pick="1"]{box-shadow:0 0 0 2px var(--marquee), 0 0 26px rgba(245,185,66,.28);}
.sns-today{font-family:'IBM Plex Mono',monospace; font-size:11px; letter-spacing:.1em;
  background:var(--ink); color:var(--marquee); border-radius:2px; padding:3px 8px;}

/* ---- прогрес по серіях ---- */
.sns-prg{color:var(--stamp); opacity:.9;}
.sns-prog{display:flex; align-items:center; gap:10px;}
.sns-pm{width:38px; height:38px; flex:none; background:none; border:1px solid rgba(42,30,26,.3);
  border-radius:2px; color:var(--ink); cursor:pointer; font-family:'IBM Plex Sans',sans-serif;
  font-size:19px; line-height:1; padding:0;}
.sns-pm:hover{background:var(--ink); color:var(--stub); border-color:var(--ink);}
.sns-pnum{font-family:'IBM Plex Mono',monospace; font-size:12.5px; letter-spacing:.08em;
  text-transform:uppercase; color:rgba(42,30,26,.72);}
.sns-ssel{width:100%; max-width:100%; margin-bottom:10px; background:rgba(42,30,26,.045);
  border:1px solid rgba(42,30,26,.3); border-radius:2px; color:var(--ink); cursor:pointer;
  font-family:'IBM Plex Sans',sans-serif; font-size:14px; padding:10px 12px;}
.sns-ssel:focus{outline:none; border-color:rgba(42,30,26,.55);}
.sns-flat{margin-top:11px; background:none; border:none; cursor:pointer; padding:2px 0;
  color:rgba(42,30,26,.5); font-family:'IBM Plex Mono',monospace; font-size:11.5px;
  letter-spacing:.08em; text-transform:uppercase; text-decoration:underline;}
.sns-flat:hover{color:var(--ink);}

/* ---- оновлення даних тайтла ---- */
.sns-refresh{background:none; border:1px solid rgba(42,30,26,.3); border-radius:2px; color:rgba(42,30,26,.7);
  cursor:pointer; font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.08em;
  text-transform:uppercase; padding:9px 14px;}
.sns-refresh:hover:not(:disabled){background:var(--ink); color:var(--stub); border-color:var(--ink);}
.sns-refresh:disabled{opacity:.5; cursor:default;}
.sns-rhint{display:block; font-size:12.5px; line-height:1.5; color:rgba(42,30,26,.45); margin-top:8px;}

/* ---- оцінки окремо в кожного ---- */
.sns-rates{display:flex; align-items:center; gap:4px 12px; flex-wrap:wrap; margin-right:auto;}
.sns-rates .sns-stars{margin-right:0;}
.sns-orate{font-family:'IBM Plex Mono',monospace; font-size:11.5px; letter-spacing:.06em;
  text-transform:uppercase; color:rgba(42,30,26,.55); white-space:nowrap;}
.sns-ticket[data-seen="1"] .sns-orate{color:rgba(110,98,91,.9);}

@media (max-width:620px){
  .sns-dice{margin-left:0; flex:1 1 100%; text-align:center;}
  .sns-resname{font-size:15px;}
  /* на телефоні штамп стає в потік, місце під нього вже не потрібне */
  .sns-ticket[data-seen="1"][data-open="0"] .sns-acts{padding-right:0;}
  .sns-cash{margin-top:14px;}
  /* стискаються за вмістом, щоб «+» не зривався на власний рядок */
  .sns-cashbtn{flex:0 1 auto; max-width:min(200px,48vw);}
  .sns-cashadd{flex:0 0 auto;}
  .sns-qadd{flex-direction:column;}
  .sns-qbtn{padding:12px 16px;}
  .sns-lrow{flex-wrap:wrap;}
  .sns-lname{flex:1 1 100%;}
}

@media (pointer:coarse){
  .sns-turn{padding:10px 12px; font-size:12px;}
  .sns-cat{padding:9px 13px;}
  .sns-qx{padding:7px 9px; font-size:14px;}
}

@media (prefers-reduced-motion:reduce){
  .sns-bulb,.sns-ticket,.sns-stamp,.sns-ghost,.sns-back{animation:none !important;}
}
`;

export default function Seans() {
  const [items, setItems] = useState([]);
  const [loadedListId, setLoadedListId] = useState(null);
  const [input, setInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [pickedId, setPickedId] = useState(null);
  const [refreshing, setRefreshing] = useState(null);
  const [msg, setMsg] = useState("");
  const [tab, setTab] = useState("todo");
  const [form, setForm] = useState("all");
  const [style, setStyle] = useState("all");
  const [q, setQ] = useState("");
  const [dense, setDense] = useState(() => localStorage.getItem("sns-dense") === "1");
  const [editId, setEditId] = useState(null);
  const [editVal, setEditVal] = useState("");
  const [confirmId, setConfirmId] = useState(null);
  const [openId, setOpenId] = useState(null);
  const [noteVal, setNoteVal] = useState("");
  const [quoteVal, setQuoteVal] = useState("");
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [listId, setListId] = useState(null);
  const loaded = Boolean(listId && loadedListId === listId);
  const [myLists, setMyLists] = useState([]);
  const [listInfo, setListInfo] = useState(null);
  const [panel, setPanel] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);
  const seq = useRef(0);

  // запамʼятовуємо режим перегляду
  useEffect(() => {
    localStorage.setItem("sns-dense", dense ? "1" : "0");
  }, [dense]);

  // набрана назва шукається сама; посилання з IMDb пошуку не потребує
  useEffect(() => {
    const q = input.trim();
    if (parseImdb(input) || q.length < 2) {
      setResults([]);
      return;
    }
    const t = setTimeout(() => runSearch(q), 400);
    return () => clearTimeout(t);
  }, [input]);

  // зміна вкладки чи фільтра скидає обраний «на сьогодні»
  useEffect(() => setPickedId(null), [tab, form, style, q, listId]);

  // хто зайшов
  useEffect(
    () =>
      onAuthStateChanged(auth, (u) => {
        setUser(u);
        setAuthReady(true);
      }),
    []
  );

  const me = () => user.displayName || user.email || "хтось";

  // усі каси акаунта; активна запамʼятовується, тож код вводиться лише раз
  useEffect(() => {
    if (!user) {
      setListId(null);
      setMyLists([]);
      setItems([]);
      setLoadedListId(null);
      return;
    }
    let alive = true;
    (async () => {
      const uref = doc(db, "users", user.uid);
      const snap = await getDoc(uref);
      const data = snap.exists() ? snap.data() : null;
      let lists = Array.isArray(data?.lists) ? data.lists.filter((l) => l?.id) : [];
      let active = data?.listId || null;

      // акаунт із часів однієї каси — переносимо його у новий формат
      if (!lists.length && active) {
        lists = [{ id: active, label: "Моя каса" }];
        await setDoc(uref, { lists }, { merge: true });
      }

      // перший вхід — заводимо власну касу
      if (!lists.length) {
        const created = await addDoc(collection(db, "lists"), {
          members: [user.uid],
          names: { [user.uid]: me() },
          createdAt: Date.now(),
        });
        active = created.id;
        lists = [{ id: active, label: "Моя каса" }];
        await setDoc(uref, { listId: active, lists }, { merge: true });
      }

      if (!active || !lists.some((l) => l.id === active)) active = lists[0].id;
      if (alive) {
        setMyLists(lists);
        setListId(active);
      }
    })().catch(() => setMsg("Каса не відкрилася. Перевірте правила доступу у Firestore."));
    return () => {
      alive = false;
    };
  }, [user]);

  // хто в касі
  useEffect(() => {
    if (!listId) return;
    return onSnapshot(doc(db, "lists", listId), (d) => setListInfo(d.data() || null));
  }, [listId]);

  // живий список квитків: зміна в базі одразу видно в обох
  useEffect(() => {
    if (!listId) {
      setItems([]);
      setLoadedListId(null);
      return;
    }
    return onSnapshot(
      collection(db, "lists", listId, "items"),
      (snap) => {
        setItems(snap.docs.map((d) => readItem(d.data())));
        setLoadedListId(listId);
      },
      () => setMsg("База не відповідає. Перевірте зʼєднання та правила доступу.")
    );
  }, [listId]);

  const ref = (id) => doc(db, "lists", listId, "items", id);

  const names = listInfo?.names ? Object.values(listInfo.names) : [];

  const userRef = () => doc(db, "users", user.uid);

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(listId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setMsg("Скопіюйте код вручну — браузер не дав доступ до буфера.");
    }
  };

  // перехід між касами: нічого вводити не треба, список кас живе в акаунті
  const switchTo = (id) => {
    if (id === listId) return;
    setListId(id);
    setOpenId(null);
    setEditId(null);
    setConfirmId(null);
    setMsg("");
    setDoc(userRef(), { listId: id }, { merge: true }).catch(() => {});
  };

  const newList = async () => {
    try {
      const created = await addDoc(collection(db, "lists"), {
        members: [user.uid],
        names: { [user.uid]: me() },
        createdAt: Date.now(),
      });
      const next = [...myLists, { id: created.id, label: `Каса ${myLists.length + 1}` }];
      await setDoc(userRef(), { listId: created.id, lists: next }, { merge: true });
      setMyLists(next);
      setListId(created.id);
      setOpenId(null);
      setMsg("");
    } catch {
      setMsg("Нову касу не вдалося відкрити.");
    }
  };

  const renameList = (id, label) => {
    const next = myLists.map((l) => (l.id === id ? { ...l, label } : l));
    setMyLists(next);
    setDoc(userRef(), { lists: next }, { merge: true }).catch(() => {});
  };

  // прибирає касу лише зі свого списку — самі квитки й членство лишаються
  const forgetList = (id) => {
    if (myLists.length < 2) return;
    const next = myLists.filter((l) => l.id !== id);
    const active = id === listId ? next[0].id : listId;
    setMyLists(next);
    if (id === listId) {
      setListId(active);
      setOpenId(null);
    }
    setDoc(userRef(), { lists: next, listId: active }, { merge: true }).catch(() => {});
  };

  const join = async () => {
    const code = joinCode.trim();
    if (!code) return;
    // цю касу вже знаємо — просто переходимо
    if (myLists.some((l) => l.id === code)) {
      switchTo(code);
      setJoinCode("");
      setPanel(false);
      return;
    }
    try {
      await updateDoc(doc(db, "lists", code), {
        members: arrayUnion(user.uid),
        [`names.${user.uid}`]: me(),
      });
      const next = [...myLists, { id: code, label: "Спільна каса" }];
      await setDoc(userRef(), { listId: code, lists: next }, { merge: true });
      setMyLists(next);
      setListId(code);
      setOpenId(null);
      setJoinCode("");
      setPanel(false);
      setMsg("");
    } catch (e) {
      setMsg(
        e?.code === "permission-denied"
          ? "Каса з таким кодом не пускає. Перевірте код або попросіть надіслати його ще раз."
          : "Приєднатись не вийшло. Перевірте зʼєднання."
      );
    }
  };

  const signIn = async () => {
    setMsg("");
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (e) {
      if (e.code !== "auth/popup-closed-by-user") setMsg(`Увійти не вийшло: ${e.code}`);
    }
  };

  // друк квитка з обраного варіанта
  const print = async (cand) => {
    setResults([]);
    setMsg("");
    setAdding(true);
    let meta = null;
    try {
      meta = await lookup(cand);
    } catch {
      meta = null;
    }
    const id = meta?.id || `tmdb${cand.tmdbId}`;
    if (items.some((i) => i.id === id)) {
      setAdding(false);
      setInput("");
      setMsg("Квиток на це вже надруковано.");
      return;
    }
    const item = {
      id,
      tmdbId: cand.tmdbId,
      addedAt: Date.now(),
      watched: false,
      watchedAt: null,
      ratings: {},
      title: meta?.title || cand.title || "Без назви",
      original: meta?.original || "",
      year: meta?.year || cand.year || "",
      form: meta?.form || (cand.tv ? "series" : "movie"),
      style: ["classic", "drama", "anime"].includes(meta?.style) ? meta.style : "classic",
      genres: Array.isArray(meta?.genres) ? meta.genres.slice(0, 3) : [],
      imdb: meta?.imdb ?? null,
      runtime: meta?.runtime || "",
      seasons: Array.isArray(meta?.seasons) ? meta.seasons : [],
      totalEps: meta?.totalEps || 0,
      progress: { s: 1, e: 0, flat: meta?.style === "anime" },
      plot: meta?.plot || "",
      note: "",
      quotes: [],
      by: me(),
      seenBy: "",
    };
    try {
      await setDoc(ref(id), item);
    } catch {
      setMsg("Квиток не зберігся в базі. Спробуйте ще раз.");
    }
    setInput("");
    setAdding(false);
    if (!meta) {
      setMsg("Дані не підтягнулися. Впишіть назву вручну — вона вже відкрита для редагування.");
      setEditId(id);
      setEditVal("");
    }
  };

  const runSearch = async (query) => {
    const my = ++seq.current;
    setSearching(true);
    try {
      const r = await search(query);
      if (my !== seq.current) return;
      setResults(r);
      setSearching(false);
      if (!r.length) setMsg("Нічого не знайшлося. Спробуйте іншу назву або вставте посилання з IMDb.");
    } catch {
      if (my !== seq.current) return;
      setSearching(false);
      setMsg("Пошук не відповідає. Перевірте зʼєднання.");
    }
  };

  // посилання з IMDb друкує квиток одразу, назва — показує варіанти
  const submit = async () => {
    const tt = parseImdb(input);
    if (tt) {
      setMsg("");
      setSearching(true);
      try {
        const found = await byImdb(tt);
        setSearching(false);
        await print(found);
      } catch {
        setSearching(false);
        setMsg("За цим посиланням нічого не знайшлося. Спробуйте пошук за назвою.");
      }
      return;
    }
    const q = input.trim();
    if (q.length < 2) {
      setMsg("Введіть назву або вставте посилання з IMDb.");
      return;
    }
    // навмисно не друкуємо перший-ліпший: на «атака титанів» першим іде спін-оф,
    // тож потрібний варіант обирає людина зі списку
    runSearch(q);
  };

  const toggle = (id) => {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    updateDoc(
      ref(id),
      i.watched
        ? { watched: false, watchedAt: null, seenBy: "" }
        : { watched: true, watchedAt: Date.now(), seenBy: me() }
    ).catch(() => setMsg("Зміна не збереглася. Перевірте зʼєднання."));
  };

  // у кожного своя оцінка; повторний клік по тій самій зірці знімає її
  const rate = (id, n) => {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    const cur = i.ratings[user.uid] || 0;
    updateDoc(ref(id), { [`ratings.${user.uid}`]: cur === n ? 0 : n }).catch(() =>
      setMsg("Оцінка не збереглася. Перевірте зʼєднання.")
    );
  };

  /* Квитки, надруковані ще через OMDb, не знають ні сезонів, ні оригінальної
     назви. Перетягуємо їх на дані TMDB, не чіпаючи того, що людина ставила
     руками: категорію, нотатку, цитати, оцінки й прогрес. */
  const refresh = async (i) => {
    setRefreshing(i.id);
    try {
      const cand = /^tt/.test(i.id)
        ? await byImdb(i.id)
        : { tmdbId: i.tmdbId, tv: i.form === "series" };
      const m = await lookup(cand);
      await updateDoc(ref(i.id), {
        tmdbId: m.tmdbId,
        title: m.title || i.title,
        original: m.original || "",
        year: m.year || i.year,
        genres: m.genres,
        imdb: m.imdb ?? i.imdb,
        runtime: m.runtime || i.runtime,
        seasons: m.seasons,
        totalEps: m.totalEps || 0,
        plot: m.plot || i.plot,
      });
      setMsg("");
    } catch {
      setMsg("Не вдалося оновити дані. Перевірте зʼєднання.");
    }
    setRefreshing(null);
  };

  const setSeason = (id, s) =>
    updateDoc(ref(id), { progress: { s, e: 0, flat: false } }).catch(() => {});

  // скільки серій у поточному відліку: усе разом або лише цей сезон
  const totalOf = (i) =>
    i.progress.flat
      ? i.totalEps || i.seasons.reduce((a, s) => a + s.eps, 0)
      : (i.seasons.find((s) => s.n === i.progress.s) || i.seasons[0] || { eps: 0 }).eps;

  // «+» на останній серії сезону перекидає на наступний, «−» — назад
  const bumpEp = (id, delta) => {
    const i = items.find((x) => x.id === id);
    if (!i || !i.seasons.length) return;

    if (i.progress.flat) {
      const e = Math.min(Math.max((i.progress.e || 0) + delta, 0), totalOf(i));
      updateDoc(ref(id), { progress: { ...i.progress, e } }).catch(() => {});
      return;
    }

    const at = Math.max(0, i.seasons.findIndex((s) => s.n === i.progress.s));
    const cur = i.seasons[at];
    let s = cur.n;
    let e = (i.progress.e || 0) + delta;
    if (e > cur.eps) {
      const next = i.seasons[at + 1];
      if (next) { s = next.n; e = 1; } else e = cur.eps;
    }
    if (e < 0) {
      const prev = i.seasons[at - 1];
      if (prev) { s = prev.n; e = prev.eps; } else e = 0;
    }
    updateDoc(ref(id), { progress: { s, e, flat: false } }).catch(() => {});
  };

  /* Перемикання відліку не має збивати місце, на якому зупинилися:
     «сезон 2, серія 4» і «серія 36» — та сама точка, просто по-різному названа. */
  const toggleFlat = (id) => {
    const i = items.find((x) => x.id === id);
    if (!i || !i.seasons.length) return;

    if (i.progress.flat) {
      let left = i.progress.e || 0;
      let next = { s: i.seasons[0].n, e: 0, flat: false };
      for (const s of i.seasons) {
        if (left <= s.eps) { next = { s: s.n, e: left, flat: false }; break; }
        left -= s.eps;
        next = { s: s.n, e: s.eps, flat: false };
      }
      updateDoc(ref(id), { progress: next }).catch(() => {});
      return;
    }

    const at = Math.max(0, i.seasons.findIndex((s) => s.n === i.progress.s));
    const before = i.seasons.slice(0, at).reduce((a, s) => a + s.eps, 0);
    updateDoc(ref(id), {
      progress: { s: i.progress.s, e: before + (i.progress.e || 0), flat: true },
    }).catch(() => {});
  };

  const remove = (id) => {
    clearTimeout(timer.current);
    setConfirmId(null);
    deleteDoc(ref(id));
  };

  const askRemove = (id) => {
    setConfirmId(id);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setConfirmId(null), 3000);
  };

  const saveTitle = (id) => {
    const t = editVal.trim();
    if (t) updateDoc(ref(id), { title: t });
    setEditId(null);
    setEditVal("");
  };

  // зворот квитка: опис, цитати й виправлення категорії
  const flip = (i) => {
    if (openId === i.id) {
      saveNote(i.id);
      setOpenId(null);
      return;
    }
    setOpenId(i.id);
    setNoteVal(i.note || "");
    setQuoteVal("");
    setConfirmId(null);
  };

  const saveNote = (id) => {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    const t = noteVal.trim();
    if (t !== (i.note || "")) updateDoc(ref(id), { note: t }).catch(() => {});
  };

  const setCat = (id, patch) => updateDoc(ref(id), patch).catch(() => {});

  const addQuote = (id) => {
    const text = quoteVal.trim();
    if (!text) return;
    const i = items.find((x) => x.id === id);
    if (!i) return;
    const q = {
      qid: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
      text,
      by: me(),
      at: Date.now(),
    };
    updateDoc(ref(id), { quotes: [...i.quotes, q] }).catch(() =>
      setMsg("Цитата не збереглася. Спробуйте ще раз.")
    );
    setQuoteVal("");
  };

  const delQuote = (id, qid) => {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    updateDoc(ref(id), { quotes: i.quotes.filter((x) => x.qid !== qid) }).catch(() => {});
  };

  const todoCount = items.filter((i) => !i.watched).length;
  const seenCount = items.length - todoCount;

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    const hit = (i) =>
      !s ||
      i.title.toLowerCase().includes(s) ||
      (i.original || "").toLowerCase().includes(s) ||
      (i.note || "").toLowerCase().includes(s) ||
      i.quotes.some((x) => (x.text || "").toLowerCase().includes(s));
    return items
      .filter((i) => (tab === "todo" ? !i.watched : i.watched))
      .filter((i) => form === "all" || i.form === form)
      .filter((i) => style === "all" || i.style === style)
      .filter(hit)
      .sort((a, b) => (tab === "todo" ? b.addedAt - a.addedAt : (b.watchedAt || 0) - (a.watchedAt || 0)));
  }, [items, tab, form, style, q]);

  // «що дивимось сьогодні» — випадковий квиток із того, що зараз на екрані
  const roll = () => {
    const pool = shown.length > 1 ? shown.filter((i) => i.id !== pickedId) : shown;
    if (!pool.length) return;
    const p = pool[Math.floor(Math.random() * pool.length)];
    setPickedId(p.id);
    setTimeout(
      () =>
        document
          .getElementById(`t-${p.id}`)
          ?.scrollIntoView({ behavior: "smooth", block: "center" }),
      60
    );
  };

  const nameOf = (uid) => listInfo?.names?.[uid] || "хтось";

  // назва сезону варта показу, лише якщо це не безлике «Сезон 3»
  const seasonName = (s) =>
    s.name && !/^(сезон|season)\s*\d+$/i.test(s.name.trim()) ? s.name : "";

  const fmt = (ts) =>
    new Date(ts).toLocaleDateString("uk-UA", { day: "2-digit", month: "short", year: "numeric" });

  if (!authReady)
    return (
      <div className="sns">
        <style>{CSS}</style>
        <div className="sns-wrap">
          <div className="sns-ghost">Перевіряю вхід…</div>
        </div>
      </div>
    );

  if (!user)
    return (
      <div className="sns">
        <style>{CSS}</style>
        <div className="sns-wrap sns-gate">
          <h1 className="sns-title">СЕАНС</h1>
          <p className="sns-sub">Квитки на фільми, серіали та аніме</p>
          <p className="sns-lead">
            Список живе в хмарі: додав квиток з ноутбука — він одразу на телефоні.
          </p>
          <button className="sns-btn sns-gbtn" onClick={signIn}>
            Увійти через Google
          </button>
          {msg && <p className="sns-msg">{msg}</p>}
        </div>
      </div>
    );

  return (
    <div className="sns">
      <style>{CSS}</style>
      <div className="sns-wrap">
        <header className="sns-head">
          <div className="sns-bulbs">
            {Array.from({ length: 14 }).map((_, n) => (
              <i key={n} className="sns-bulb" style={{ animationDelay: `${n * 0.24}s` }} />
            ))}
          </div>
          <div className="sns-headrow">
            <div>
              <h1 className="sns-title">СЕАНС</h1>
              <p className="sns-sub">
                {names.length > 1 ? `Спільна каса: ${names.join(", ")}` : "Квитки на фільми, серіали та аніме"}
              </p>
            </div>
            <div className="sns-tally">
              У черзі <b>{todoCount}</b>
              <br />
              Переглянуто <b>{seenCount}</b>
              <br />
              <button className="sns-out" onClick={() => setPanel(!panel)}>
                спільний доступ
              </button>
              <span className="sns-sep">·</span>
              <button className="sns-out" onClick={() => signOut(auth)}>
                вийти
              </button>
            </div>
          </div>

          <div className="sns-cash">
            <span className="sns-cashlab">каса</span>
            {myLists.map((l) => (
              <button
                key={l.id}
                className="sns-cashbtn"
                data-on={l.id === listId ? 1 : 0}
                onClick={() => switchTo(l.id)}
                title={l.id === listId ? "Ви тут" : "Перейти до цієї каси"}
              >
                {l.label || "Без назви"}
              </button>
            ))}
            <button
              className="sns-cashbtn sns-cashadd"
              onClick={newList}
              title="Відкрити ще одну власну касу"
              aria-label="Відкрити ще одну касу"
            >
              +
            </button>
          </div>

          <div className="sns-slotwrap">
            <div className="sns-slot">
              <input
                className="sns-input"
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !adding) submit();
                  if (e.key === "Escape") setResults([]);
                }}
                placeholder="Назва або посилання з IMDb"
                aria-label="Назва або посилання з IMDb"
                autoComplete="off"
                autoCorrect="off"
                spellCheck="false"
              />
              <button className="sns-btn" onClick={submit} disabled={adding}>
                {adding
                  ? "Друкую…"
                  : searching
                  ? "Шукаю…"
                  : parseImdb(input)
                  ? "Надрукувати квиток"
                  : "Знайти"}
              </button>
            </div>

            {results.length > 0 && (
              <div className="sns-res">
                {results.map((r) => (
                  <button
                    key={`${r.tv ? "tv" : "m"}${r.tmdbId}`}
                    className="sns-resitem"
                    onClick={() => print(r)}
                  >
                    <span className="sns-resname">{r.title}</span>
                    <span className="sns-resmeta">
                      {r.tv ? "серіал" : "фільм"}
                      {r.year ? ` · ${r.year}` : ""}
                      {r.original && r.original !== r.title ? ` · ${r.original}` : ""}
                    </span>
                  </button>
                ))}
              </div>
            )}
          </div>
          {msg && <p className="sns-msg">{msg}</p>}

          {loaded && (
            <Recommendations
              key={`${user.uid}:${listId}`}
              user={user}
              tickets={items.filter((item) => !item.watched).slice(0, 75).map((item) => ({
                title: item.title?.slice(0, 160),
                year: item.year,
                category: catLabel(item.form, item.style),
                genres: item.genres.slice(0, 3),
              }))}
            />
          )}

          {panel && (
            <div className="sns-panel">
              <p className="sns-plabel">Код цієї каси — передайте його другій людині</p>
              <div className="sns-row">
                <code>{listId || "…"}</code>
                <button className="sns-pbtn" onClick={copyCode}>
                  {copied ? "скопійовано" : "копіювати"}
                </button>
              </div>

              <p className="sns-plabel">Приєднатись до чужої каси</p>
              <div className="sns-row">
                <input
                  className="sns-input"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  onKeyDown={(e) => e.key === "Enter" && join()}
                  placeholder="встав код"
                  autoComplete="off"
                  autoCapitalize="off"
                  autoCorrect="off"
                  spellCheck="false"
                />
                <button className="sns-pbtn" onClick={join}>
                  Приєднатись
                </button>
              </div>

              <p className="sns-plabel">Мої каси — назви видно лише вам</p>
              {myLists.map((l) => (
                <div className="sns-lrow" key={l.id}>
                  <input
                    className="sns-lname"
                    value={l.label || ""}
                    onChange={(e) => renameList(l.id, e.target.value)}
                    placeholder="Назва каси"
                    aria-label="Назва каси"
                  />
                  <span className="sns-lcode">{l.id === listId ? "активна" : ""}</span>
                  {myLists.length > 1 && (
                    <button
                      className="sns-lx"
                      onClick={() => forgetList(l.id)}
                      title="Прибрати зі списку — квитки лишаться, повернутись можна за кодом"
                    >
                      прибрати
                    </button>
                  )}
                </div>
              ))}

              <p className="sns-hint">
                Одна людина ділиться кодом, друга його вставляє — далі список у вас спільний. Код вводиться один
                раз: каса лишається у вашому списку, і перемикатись між своєю та спільною можна кнопками вгорі.
                «Прибрати» — це лише для себе, квитки й доступ нікуди не зникають.
              </p>
            </div>
          )}
        </header>

        <nav className="sns-tabs">
          <button className="sns-tab" data-on={tab === "todo" ? 1 : 0} onClick={() => setTab("todo")}>
            До перегляду
          </button>
          <button className="sns-tab" data-on={tab === "seen" ? 1 : 0} onClick={() => setTab("seen")}>
            Переглянуто
          </button>
          <button
            className="sns-view"
            data-on={dense ? 1 : 0}
            onClick={() => setDense(!dense)}
            aria-pressed={dense}
            title={dense ? "Показати квитки повністю" : "Стиснути квитки"}
          >
            <i />
            <span>{dense ? "детально" : "щільно"}</span>
          </button>
        </nav>

        <div className="sns-tools" style={{ marginBottom: 9 }}>
          {[["all", "усе"], ...FORMS].map(([k, label]) => (
            <button key={k} className="sns-chip" data-on={form === k ? 1 : 0} onClick={() => setForm(k)}>
              {label}
            </button>
          ))}
          <input
            className="sns-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Пошук за назвою, описом, цитатою"
            aria-label="Пошук"
            type="search"
          />
        </div>

        <div className="sns-tools" style={{ marginTop: 0 }}>
          {[["all", "усі стилі"], ...STYLES].map(([k, label]) => (
            <button key={k} className="sns-chip" data-on={style === k ? 1 : 0} onClick={() => setStyle(k)}>
              {label}
            </button>
          ))}
          {tab === "todo" && shown.length > 1 && (
            <button className="sns-dice" onClick={roll} title="Витягнути випадковий квиток">
              що дивимось?
            </button>
          )}
        </div>

        {adding && <div className="sns-ghost">Друкується квиток…</div>}

        {loaded && shown.length === 0 && !adding && (
          <div className="sns-empty">
            <p>{tab === "todo" ? "Каса порожня" : "Зала поки порожня"}</p>
            <small>
              {tab === "todo"
                ? "Встав посилання з IMDb — назва, рік і жанри підтягнуться самі."
                : "Познач квитки як переглянуті — вони переїдуть сюди зі штампом і оцінкою."}
            </small>
          </div>
        )}

        <div className="sns-list" data-dense={dense ? 1 : 0}>
          {shown.map((i) => (
            <article
              key={i.id}
              id={`t-${i.id}`}
              className="sns-ticket"
              data-seen={i.watched ? 1 : 0}
              data-confirm={confirmId === i.id ? 1 : 0}
              data-open={openId === i.id ? 1 : 0}
              data-mark={i.note || i.quotes.length ? 1 : 0}
              data-pick={pickedId === i.id ? 1 : 0}
            >
              <div className="sns-stub">
                <span className="sns-serial">{i.id.toUpperCase()}</span>
                <span className="sns-hole" />
              </div>

              {openId === i.id ? (
                <div className="sns-body">
                  <button
                    className="sns-turnback"
                    onClick={() => flip(i)}
                    title="Повернути квиток лицем"
                  >
                    ← лице
                  </button>

                  <div className="sns-back">
                    <h2 className="sns-name">{i.title}</h2>

                    <div className="sns-sec">
                      <span className="sns-slabel">Категорія</span>
                      <div className="sns-cats">
                        {FORMS.map(([k, , one]) => (
                          <button
                            key={k}
                            className="sns-cat"
                            data-on={i.form === k ? 1 : 0}
                            onClick={() => setCat(i.id, { form: k })}
                          >
                            {one}
                          </button>
                        ))}
                      </div>
                      <div className="sns-cats">
                        {STYLES.map(([k, , one]) => (
                          <button
                            key={k}
                            className="sns-cat"
                            data-on={i.style === k ? 1 : 0}
                            onClick={() => setCat(i.id, { style: k })}
                          >
                            {one}
                          </button>
                        ))}
                      </div>
                    </div>

                    {i.form === "series" && (
                      <>
                        <hr className="sns-brule" />
                        <div className="sns-sec">
                          <span className="sns-slabel">Прогрес</span>
                          {i.seasons.length === 0 ? (
                            <p className="sns-qempty">
                              Сезони ще не завантажені — натисніть «оновити дані» внизу.
                            </p>
                          ) : (
                            <>
                              {!i.progress.flat &&
                                i.seasons.length > 1 &&
                                (i.seasons.length > 6 ? (
                                  // 20 кнопок у ряд — стіна; довгі серіали ховаємо у список
                                  <select
                                    className="sns-ssel"
                                    value={i.progress.s}
                                    onChange={(e) => setSeason(i.id, Number(e.target.value))}
                                    aria-label="Сезон"
                                  >
                                    {i.seasons.map((s) => (
                                      <option key={s.n} value={s.n}>
                                        Сезон {s.n}
                                        {seasonName(s) ? ` — ${seasonName(s)}` : ""} · {s.eps} сер.
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <div className="sns-cats">
                                    {i.seasons.map((s) => (
                                      <button
                                        key={s.n}
                                        className="sns-cat"
                                        data-on={i.progress.s === s.n ? 1 : 0}
                                        onClick={() => setSeason(i.id, s.n)}
                                      >
                                        сезон {s.n}
                                      </button>
                                    ))}
                                  </div>
                                ))}

                              <div className="sns-prog">
                                <button
                                  className="sns-pm"
                                  onClick={() => bumpEp(i.id, -1)}
                                  aria-label="Попередня серія"
                                >
                                  −
                                </button>
                                {/* саме «/», а не «з»: велика З у моношрифті
                                    невідрізненна від трійки — «4 З 7» читається як «4 3 7» */}
                                <span className="sns-pnum">
                                  {i.progress.e > 0
                                    ? `серія ${i.progress.e} / ${totalOf(i)}`
                                    : `ще не починали · ${totalOf(i)} серій`}
                                </span>
                                <button
                                  className="sns-pm"
                                  onClick={() => bumpEp(i.id, 1)}
                                  aria-label="Наступна серія"
                                >
                                  +
                                </button>
                              </div>

                              {i.seasons.length > 1 && (
                                <button className="sns-flat" onClick={() => toggleFlat(i.id)}>
                                  {i.progress.flat ? "рахувати за сезонами" : "рахувати підряд"}
                                </button>
                              )}
                            </>
                          )}
                        </div>
                      </>
                    )}

                    {i.plot && (
                      <>
                        <hr className="sns-brule" />
                        <div className="sns-sec">
                          <span className="sns-slabel">Сюжет</span>
                          <p className="sns-plot">{i.plot}</p>
                        </div>
                      </>
                    )}

                    <hr className="sns-brule" />
                    <div className="sns-sec">
                      <span className="sns-slabel">Нотатки</span>
                      <textarea
                        className="sns-note"
                        value={noteVal}
                        onChange={(e) => setNoteVal(e.target.value)}
                        onBlur={() => saveNote(i.id)}
                        placeholder="Враження, чому додали, кому порадити…"
                      />
                    </div>

                    <hr className="sns-brule" />
                    <div className="sns-sec">
                      <span className="sns-slabel">
                        Цитати{i.quotes.length ? ` · ${i.quotes.length}` : ""}
                      </span>
                      {i.quotes.length === 0 && (
                        <p className="sns-qempty">Поки жодної. Запишіть те, що зачепило.</p>
                      )}
                      {i.quotes.map((qt) => (
                        <blockquote className="sns-quote" key={qt.qid}>
                          <p>{qt.text}</p>
                          <p className="sns-qmeta">
                            {names.length > 1 && qt.by ? `${qt.by} · ` : ""}
                            {qt.at ? fmt(qt.at) : ""}
                          </p>
                          <button
                            className="sns-qx"
                            onClick={() => delQuote(i.id, qt.qid)}
                            aria-label="Прибрати цитату"
                          >
                            ✕
                          </button>
                        </blockquote>
                      ))}
                      <div className="sns-qadd">
                        <input
                          className="sns-qin"
                          value={quoteVal}
                          onChange={(e) => setQuoteVal(e.target.value)}
                          onKeyDown={(e) => e.key === "Enter" && addQuote(i.id)}
                          placeholder="Нова цитата"
                          aria-label="Нова цитата"
                        />
                        <button className="sns-qbtn" onClick={() => addQuote(i.id)}>
                          Записати
                        </button>
                      </div>
                    </div>

                    <hr className="sns-brule" />
                    <div className="sns-sec">
                      <button
                        className="sns-refresh"
                        onClick={() => refresh(i)}
                        disabled={refreshing === i.id}
                      >
                        {refreshing === i.id ? "оновлюю…" : "оновити дані з TMDB"}
                      </button>
                      <span className="sns-rhint">
                        підтягне назву, оригінал, жанри, сюжет і сезони; категорію, нотатку,
                        цитати й оцінки не чіпає
                      </span>
                    </div>
                  </div>
                </div>
              ) : (
              <div className="sns-body">
                <button
                  className="sns-del"
                  aria-label="Видалити квиток"
                  onClick={() => (confirmId === i.id ? remove(i.id) : askRemove(i.id))}
                >
                  {confirmId === i.id ? "точно видалити?" : "✕"}
                </button>

                {editId === i.id ? (
                  <input
                    className="sns-edit"
                    autoFocus
                    value={editVal}
                    onChange={(e) => setEditVal(e.target.value)}
                    onBlur={() => saveTitle(i.id)}
                    onKeyDown={(e) => e.key === "Enter" && saveTitle(i.id)}
                    placeholder="Назва"
                  />
                ) : (
                  <h2
                    className="sns-name"
                    onClick={() => {
                      setEditId(i.id);
                      setEditVal(i.title === "Без назви" ? "" : i.title);
                    }}
                    title="Натисніть, щоб змінити назву"
                  >
                    {i.title}
                  </h2>
                )}
                {i.original && <p className="sns-orig">{i.original}</p>}

                <div className="sns-meta">
                  <span>{catLabel(i.form, i.style)}</span>
                  {i.year && <span>{i.year}</span>}
                  {i.runtime && <span>{i.runtime}</span>}
                  {i.form === "series" && i.progress.e > 0 && (
                    <span className="sns-prg">
                      {i.progress.flat ? `Е${i.progress.e}` : `С${i.progress.s} · Е${i.progress.e}`}
                    </span>
                  )}
                  {i.imdb && <span>IMDb {i.imdb}</span>}
                  {pickedId === i.id && <span className="sns-today">сьогодні</span>}
                  {i.genres.map((g) => (
                    <span key={g} className="sns-genre">
                      {g}
                    </span>
                  ))}
                  {(i.note || i.quotes.length > 0) && (
                    <span className="sns-mark">
                      {i.note ? "нотатки" : ""}
                      {i.note && i.quotes.length ? " · " : ""}
                      {i.quotes.length ? `цитат ${i.quotes.length}` : ""}
                    </span>
                  )}
                  {names.length > 1 && i.by && <span>· додав {i.by}</span>}
                </div>

                <hr className="sns-rule" />

                <div className="sns-acts">
                  {i.watched ? (
                    <>
                      <span className="sns-rates">
                        <span className="sns-stars">
                          {[1, 2, 3, 4, 5].map((n) => (
                            <button
                              key={n}
                              className="sns-star"
                              data-on={n <= (i.ratings[user.uid] || 0) ? 1 : 0}
                              onClick={() => rate(i.id, n)}
                              aria-label={`Моя оцінка ${n}`}
                            >
                              ★
                            </button>
                          ))}
                        </span>
                        {Object.entries(i.ratings)
                          .filter(([uid, n]) => uid !== user.uid && n > 0)
                          .map(([uid, n]) => (
                            <span className="sns-orate" key={uid}>
                              {nameOf(uid)} {"★".repeat(n)}
                            </span>
                          ))}
                        {!Object.values(i.ratings).some((n) => n > 0) && i.rating > 0 && (
                          <span className="sns-orate">спільна {"★".repeat(i.rating)}</span>
                        )}
                      </span>
                      <button className="sns-act" onClick={() => toggle(i.id)}>
                        Повернути в чергу
                      </button>
                      <span className="sns-meta" style={{ margin: 0 }}>
                        {i.watchedAt ? fmt(i.watchedAt) : ""}
                        {names.length > 1 && i.seenBy ? ` · ${i.seenBy}` : ""}
                      </span>
                    </>
                  ) : (
                    <>
                      <button className="sns-act" data-key="1" onClick={() => toggle(i.id)}>
                        Переглянув
                      </button>
                      <span className="sns-meta" style={{ margin: 0 }}>
                        додано {fmt(i.addedAt)}
                      </span>
                    </>
                  )}
                  <button className="sns-turn" onClick={() => flip(i)} title="Перевернути квиток">
                    {dense ? "→" : "зворот →"}
                  </button>
                </div>

                {i.watched && <span className="sns-stamp">ПЕРЕГЛЯНУТО</span>}
              </div>
              )}
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}
