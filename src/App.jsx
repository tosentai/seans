import { useState, useEffect, useMemo, useRef } from "react";
import { onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import {
  collection, doc, onSnapshot, setDoc, updateDoc, deleteDoc, getDoc, addDoc, arrayUnion,
} from "firebase/firestore";
import { auth, db, googleProvider } from "./firebase";

const KIND_LABEL = { movie: "ФІЛЬМ", series: "СЕРІАЛ", anime: "АНІМЕ" };

function parseImdb(input) {
  const m = String(input || "").match(/tt\d{6,10}/i);
  return m ? m[0].toLowerCase() : null;
}

function normKind(k) {
  const v = String(k || "").toLowerCase();
  if (v.includes("anime")) return "anime";
  if (v.includes("series") || v.includes("tv")) return "series";
  return "movie";
}

/* ---------- дані з IMDb через OMDb ----------
   Безкоштовний ключ: omdbapi.com/apikey.aspx (Free, 1000 запитів на добу).
   Ключ кладемо у файл .env поруч із package.json:  VITE_OMDB_KEY=твій_ключ  */
const OMDB_KEY = import.meta.env.VITE_OMDB_KEY;

const GENRES = {
  Action: "екшн", Adventure: "пригоди", Animation: "анімація", Biography: "біографія",
  Comedy: "комедія", Crime: "кримінал", Documentary: "документальний", Drama: "драма",
  Family: "сімейний", Fantasy: "фентезі", History: "історія", Horror: "жахи",
  Music: "музика", Musical: "мюзикл", Mystery: "містика", Romance: "мелодрама",
  "Sci-Fi": "фантастика", Sport: "спорт", Thriller: "трилер", War: "війна", Western: "вестерн",
};

async function lookup(id) {
  if (!OMDB_KEY) throw new Error("no key");
  const res = await fetch(`https://www.omdbapi.com/?i=${id}&apikey=${OMDB_KEY}`);
  const d = await res.json();
  if (d.Response === "False") throw new Error(d.Error || "not found");

  const raw = (d.Genre || "").split(",").map((x) => x.trim()).filter(Boolean);
  const isAnime = /Animation/i.test(d.Genre || "") && /Japan/i.test(d.Country || "");

  return {
    title: d.Title,
    originalTitle: "",
    year: d.Year,
    kind: isAnime ? "anime" : d.Type === "series" ? "series" : "movie",
    genres: raw.slice(0, 3).map((x) => GENRES[x] || x.toLowerCase()),
    imdbRating: d.imdbRating && d.imdbRating !== "N/A" ? Number(d.imdbRating) : null,
    runtime:
      d.Runtime && d.Runtime !== "N/A"
        ? d.Runtime
        : d.totalSeasons
        ? `${d.totalSeasons} сезон(ів)`
        : "",
    country: d.Country,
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
.sns-body{flex:1; min-width:0; padding:clamp(16px,4vw,20px) clamp(16px,4vw,22px) clamp(15px,3.5vw,18px) clamp(17px,4.5vw,24px); position:relative;}
.sns-name{font-family:'Oswald',sans-serif; font-weight:500; font-size:clamp(21px, 5.4vw, 27px); line-height:1.18;
  margin:0; padding-right:34px; word-break:break-word; cursor:text;}
.sns-ticket[data-confirm="1"] .sns-name{padding-right:132px;}
.sns-orig{font-size:14px; color:rgba(42,30,26,.55); margin:3px 0 0;}
.sns-ticket[data-seen="1"] .sns-orig{color:rgba(110,98,91,.8);}
.sns-meta{font-family:'IBM Plex Mono',monospace; font-size:12px; letter-spacing:.09em; text-transform:uppercase;
  margin:14px 0 0; opacity:.72; display:flex; flex-wrap:wrap; gap:7px 11px; align-items:center;}
.sns-meta span{white-space:nowrap;}
.sns-rule{border:none; border-top:1px dashed rgba(42,30,26,.25); margin:16px 0 13px;}
.sns-acts{display:flex; align-items:center; gap:12px 16px; flex-wrap:wrap;}
.sns-act{background:none; border:1px solid rgba(42,30,26,.35); border-radius:2px; color:inherit; cursor:pointer;
  font-family:'Oswald',sans-serif; font-size:14.5px; letter-spacing:.1em; text-transform:uppercase; padding:9px 16px;}
.sns-act:hover{background:rgba(42,30,26,.08);}
.sns-act[data-key="1"]{background:var(--ink); color:var(--stub); border-color:var(--ink);}
.sns-act[data-key="1"]:hover{background:#3D2C26;}
.sns-stars{display:flex; gap:2px; margin-left:auto;}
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

/* ---- сітка квитків ---- */
.sns-list{display:grid; gap:14px; align-items:start;}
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
.sns-list[data-dense="1"] .sns-acts{margin-top:9px; gap:8px 10px;}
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

@media (prefers-reduced-motion:reduce){
  .sns-bulb,.sns-ticket,.sns-stamp,.sns-ghost{animation:none !important;}
}
`;

export default function Seans() {
  const [items, setItems] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [input, setInput] = useState("");
  const [adding, setAdding] = useState(false);
  const [msg, setMsg] = useState("");
  const [tab, setTab] = useState("todo");
  const [kind, setKind] = useState("all");
  const [q, setQ] = useState("");
  const [dense, setDense] = useState(() => localStorage.getItem("sns-dense") === "1");
  const [editId, setEditId] = useState(null);
  const [editVal, setEditVal] = useState("");
  const [confirmId, setConfirmId] = useState(null);
  const [user, setUser] = useState(null);
  const [authReady, setAuthReady] = useState(false);
  const [listId, setListId] = useState(null);
  const [listInfo, setListInfo] = useState(null);
  const [panel, setPanel] = useState(false);
  const [joinCode, setJoinCode] = useState("");
  const [copied, setCopied] = useState(false);
  const timer = useRef(null);

  // запамʼятовуємо режим перегляду
  useEffect(() => {
    localStorage.setItem("sns-dense", dense ? "1" : "0");
  }, [dense]);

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

  // до якої каси прикріплений акаунт; якщо ще ні до якої — заводимо нову
  useEffect(() => {
    if (!user) {
      setListId(null);
      setItems([]);
      setLoaded(false);
      return;
    }
    let alive = true;
    (async () => {
      const uref = doc(db, "users", user.uid);
      const snap = await getDoc(uref);
      let id = snap.exists() ? snap.data().listId : null;
      if (!id) {
        const created = await addDoc(collection(db, "lists"), {
          members: [user.uid],
          names: { [user.uid]: me() },
          createdAt: Date.now(),
        });
        id = created.id;
        await setDoc(uref, { listId: id }, { merge: true });
      }
      if (alive) setListId(id);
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
      setLoaded(false);
      return;
    }
    return onSnapshot(
      collection(db, "lists", listId, "items"),
      (snap) => {
        setItems(snap.docs.map((d) => d.data()));
        setLoaded(true);
      },
      () => setMsg("База не відповідає. Перевірте зʼєднання та правила доступу.")
    );
  }, [listId]);

  const ref = (id) => doc(db, "lists", listId, "items", id);

  const names = listInfo?.names ? Object.values(listInfo.names) : [];

  const copyCode = async () => {
    try {
      await navigator.clipboard.writeText(listId);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setMsg("Скопіюйте код вручну — браузер не дав доступ до буфера.");
    }
  };

  const join = async () => {
    const code = joinCode.trim();
    if (!code || code === listId) return;
    try {
      await updateDoc(doc(db, "lists", code), {
        members: arrayUnion(user.uid),
        [`names.${user.uid}`]: me(),
      });
      await setDoc(doc(db, "users", user.uid), { listId: code }, { merge: true });
      setListId(code);
      setJoinCode("");
      setPanel(false);
      setMsg("");
    } catch {
      setMsg("Код не підійшов. Перевірте, чи скопійований він повністю.");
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

  const add = async () => {
    const id = parseImdb(input);
    if (!id) {
      setMsg("Потрібне посилання виду imdb.com/title/tt0111161 або сам код tt0111161.");
      return;
    }
    if (items.some((i) => i.id === id)) {
      setMsg("Квиток на це вже надруковано.");
      return;
    }
    setMsg("");
    setAdding(true);
    let meta = null;
    try {
      meta = await lookup(id);
    } catch {
      meta = null;
    }
    const item = {
      id,
      addedAt: Date.now(),
      watched: false,
      watchedAt: null,
      rating: 0,
      title: meta?.title || "Без назви",
      original: meta?.originalTitle && meta.originalTitle !== meta.title ? meta.originalTitle : "",
      year: meta?.year || "",
      kind: normKind(meta?.kind),
      genres: Array.isArray(meta?.genres) ? meta.genres.slice(0, 3) : [],
      imdb: meta?.imdbRating ?? null,
      runtime: meta?.runtime || "",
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
      setMsg("Дані з IMDb не підтягнулися. Впишіть назву вручну — вона вже відкрита для редагування.");
      setEditId(id);
      setEditVal("");
    }
  };

  const toggle = (id) => {
    const i = items.find((x) => x.id === id);
    if (!i) return;
    updateDoc(
      ref(id),
      i.watched
        ? { watched: false, watchedAt: null, rating: 0, seenBy: "" }
        : { watched: true, watchedAt: Date.now(), seenBy: me() }
    );
  };

  const rate = (id, n) => {
    const i = items.find((x) => x.id === id);
    if (i) updateDoc(ref(id), { rating: i.rating === n ? 0 : n });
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

  const todoCount = items.filter((i) => !i.watched).length;
  const seenCount = items.length - todoCount;

  const shown = useMemo(() => {
    const s = q.trim().toLowerCase();
    return items
      .filter((i) => (tab === "todo" ? !i.watched : i.watched))
      .filter((i) => kind === "all" || i.kind === kind)
      .filter((i) => !s || i.title.toLowerCase().includes(s) || (i.original || "").toLowerCase().includes(s))
      .sort((a, b) => (tab === "todo" ? b.addedAt - a.addedAt : (b.watchedAt || 0) - (a.watchedAt || 0)));
  }, [items, tab, kind, q]);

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

          <div className="sns-slot">
            <input
              className="sns-input"
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => e.key === "Enter" && !adding && add()}
              placeholder="https://www.imdb.com/title/tt0111161/"
              aria-label="Посилання з IMDb"
              inputMode="url"
              autoComplete="off"
              autoCapitalize="off"
              autoCorrect="off"
              spellCheck="false"
            />
            <button className="sns-btn" onClick={add} disabled={adding}>
              {adding ? "Друкую…" : "Надрукувати квиток"}
            </button>
          </div>
          {msg && <p className="sns-msg">{msg}</p>}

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

              <p className="sns-hint">
                Одна людина ділиться кодом, друга його вставляє — далі список у вас спільний. Квитки, які були у
                вашій попередній касі, нікуди не зникають: повернутись до неї можна за її кодом.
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

        <div className="sns-tools">
          {[
            ["all", "усе"],
            ["movie", "фільми"],
            ["series", "серіали"],
            ["anime", "аніме"],
          ].map(([k, label]) => (
            <button key={k} className="sns-chip" data-on={kind === k ? 1 : 0} onClick={() => setKind(k)}>
              {label}
            </button>
          ))}
          <input
            className="sns-search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="Пошук за назвою"
            aria-label="Пошук за назвою"
            type="search"
          />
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
              className="sns-ticket"
              data-seen={i.watched ? 1 : 0}
              data-confirm={confirmId === i.id ? 1 : 0}
            >
              <div className="sns-stub">
                <span className="sns-serial">{i.id.toUpperCase()}</span>
                <span className="sns-hole" />
              </div>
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
                  <span>{KIND_LABEL[i.kind]}</span>
                  {i.year && <span>{i.year}</span>}
                  {i.runtime && <span>{i.runtime}</span>}
                  {i.imdb && <span>IMDb {i.imdb}</span>}
                  {i.genres.map((g) => (
                    <span key={g} className="sns-genre">
                      {g}
                    </span>
                  ))}
                  {names.length > 1 && i.by && <span>· додав {i.by}</span>}
                </div>

                <hr className="sns-rule" />

                <div className="sns-acts">
                  {i.watched ? (
                    <>
                      <button className="sns-act" onClick={() => toggle(i.id)}>
                        Повернути в чергу
                      </button>
                      <span className="sns-meta" style={{ margin: 0 }}>
                        {i.watchedAt ? fmt(i.watchedAt) : ""}
                        {names.length > 1 && i.seenBy ? ` · ${i.seenBy}` : ""}
                      </span>
                      <span className="sns-stars">
                        {[1, 2, 3, 4, 5].map((n) => (
                          <button
                            key={n}
                            className="sns-star"
                            data-on={n <= i.rating ? 1 : 0}
                            onClick={() => rate(i.id, n)}
                            aria-label={`Оцінка ${n}`}
                          >
                            ★
                          </button>
                        ))}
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
                </div>

                {i.watched && <span className="sns-stamp">ПЕРЕГЛЯНУТО</span>}
              </div>
            </article>
          ))}
        </div>
      </div>
    </div>
  );
}