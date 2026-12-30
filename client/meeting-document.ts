import type { MeetingNotes, MeetingRecap } from "../shared/meetings";
import type { meetingOutputCopy } from "./strings";

function escapeText(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;").replaceAll("'", "&#39;");
}

export function clock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map((part) => String(part).padStart(2, "0")).join(":");
}

const symbols = {
  topic: "M4 4h16v16H4zM8 9h8M8 14h5",
  time: "M21 12A9 9 0 1 1 12 3a9 9 0 0 1 9 9M12 7v5l3 2",
  list: "M9 5h12M9 12h12M9 19h12M3 5l1 1 2-3M3 12l1 1 2-3M3 19l1 1 2-3",
};

function icon(name: keyof typeof symbols) {
  return `<svg viewBox="0 0 24 24" aria-hidden="true" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"
    stroke-linejoin="round" fill="none"><path d="${symbols[name]}"/></svg>`;
}

const inventory = `<svg class="art" viewBox="0 0 248 180" aria-hidden="true" fill="none" stroke-linejoin="round" stroke-linecap="round">
    <path d="m4 125 104-47 136 46-99 55z" fill="#639bff" opacity=".1"/>
    <path d="m5 118 105-50 132 50-98 54Z" stroke="var(--accent)" opacity=".65" stroke-dasharray="3 5"/>
    <g transform="matrix(1 -.13 0 1 48 27)">
      <rect width="130" height="90" rx="7" x="-5" y="-3" fill="#507dd2"/>
      <rect width="130" height="90" rx="7" fill="#82a7ec" stroke="#bbdbff"/>
      <path d="M9 12h27" stroke="#38578d" stroke-width="4"/>
      <circle cx="115" cy="12" r="2" fill="#def2ff"/>
      <rect x="8" y="21" width="54" height="61" fill="#f9fbff" rx="3"/>
      <rect x="67" y="21" width="54" height="61" fill="#e3efff" rx="3"/>
      <path d="M15 30h18M74 30h18" stroke="#4768c1" stroke-width="3.4"/>
      <path d="M15 39h38M15 45h32M15 51h36M15 57h28M15 66h37M15 72h30" stroke="#88a2cd" stroke-width="2.3"/>
      <path d="M75 41h38M75 55h38M75 69h38" stroke="#fff" stroke-width="9"/>
      <path d="M75 41h20M75 55h13M75 69h24" stroke="#698bd6" stroke-width="2"/>
    </g>
    <g transform="translate(15 102)">
      <path d="M0 0 41 17v39L0 37Z" fill="#5683df"/>
      <path d="M41 17 82-2v38L41 56Z" fill="#3e5fb2"/>
      <path d="M0 0 41-19 82-2 41 17Z" fill="#adcfff"/>
      <path d="M14-6 55 11v14l12-6V5L26-12Z" fill="#f0fbff" opacity=".74"/>
      <g transform="matrix(1 .43 0 1 7 12)"><rect width="24" height="16" fill="#f6faff" rx="1.5"/>
      <path d="M4 3v10M6 3v10M10 3v10M12 3v10M17 3v10M20 3v10" stroke="#263d79" stroke-width="1.3"/></g>
    </g>
    <g transform="rotate(13 180 106)">
      <rect x="145" y="48" width="65" height="109" rx="12" fill="#1e335f"/>
      <rect x="151" y="45" width="65" height="109" rx="12" fill="#344b85" stroke="#83a7e4" stroke-width="1.4"/>
      <path d="M150 76v18m67-18v18" stroke="#67dac9" stroke-width="4"/>
      <path d="M176 52h15" stroke="#92a9dd" stroke-width="2.5"/>
      <rect x="157" y="59" width="53" height="68" rx="4" fill="#e3efff"/>
      <path d="M163 82v-6h6m29 0h6v6m0 15v6h-6m-29 0h-6v-6" stroke="#398a89" stroke-width="2"/>
      <path d="M169 82v15m3-15v15m4-15v15m6-15v15m3-15v15m4-15v15m3-15v15m6-15v15" stroke="#243b6b" stroke-width="2"/>
      <path d="M161 89h46" stroke="#16bb9c" stroke-width="2.8"/>
      <path d="M168 116h31" stroke="#8aa3d0" stroke-width="3"/>
      <rect x="174" y="134" width="20" height="10" rx="4" fill="#70ddc1"/>
      <path d="M161 139h6m33 0h6" stroke="#bccbf4" stroke-width="2.5"/>
    </g>
    <circle cx="121" cy="116" r="18" fill="#70ddc1" stroke="#93ffe6"/>
    <path d="m113 116 6 6 11-12" stroke="#143f53" stroke-width="3.3"/>
  </svg>`;

const documentArt = `<svg class="art" aria-hidden="true" viewBox="0 0 200 142" fill="none" stroke-linecap="round">
  <g transform="rotate(-14 87 74)">
    <rect x="35" y="18" width="87" height="110" rx="8" fill="#638ee4"/>
    <path d="M49 43h55M49 59h41M49 75h54M49 91h35" stroke="#bbdaff" stroke-width="5"/>
  </g>
  <g transform="rotate(10 111 67)">
    <rect x="71" y="10" width="88" height="112" rx="8" fill="#e3efff" stroke="#a4c7ff"/>
    <path d="M86 33h32M86 54h56M86 68h44M86 82h52" stroke="#507dd2" stroke-width="5"/>
  </g>
  <circle cx="150" cy="102" r="24" fill="#55cbb3"/><path d="m139 102 8 8 15-16" stroke="#143f53" stroke-width="4"/>
</svg>`;

type Copy = Pick<ReturnType<typeof meetingOutputCopy>, "topics" | "timeline" | "highlights" | "verify" | "actions">;
type Colors = { foreground: string; foregroundMuted: string; border: string };
type Entry = MeetingNotes["topics"][number]["items"][number] & { ms?: number };

export function recapContent(notes: MeetingNotes, data: MeetingRecap) {
  const actions: Entry[] = [];
  let index = 0;
  const topics = notes.topics.map((topic, i) => {
    const points: Entry[] = [], asides: Entry[] = [];
    for (const item of topic.items) {
      const entry = { ...item, ms: data.times?.[index++] };
      if (item.kind === "action") actions.push(entry);
      else if (item.kind) asides.push(entry);
      else points.push(entry);
    }
    const start = data.topicStarts?.[i];
    const times = points.flatMap(({ ms }) => ms === undefined ? [] : [ms]);
    const at = start ?? (times.length ? Math.min(...times) : undefined);
    return { ...topic, points, asides, at };
  }).filter(topic => topic.points.length || topic.asides.length);
  actions.sort((a, b) => a.seq - b.seq);
  return { topics, actions };
}

function styles(fontSize: number, colors: Colors, dark: boolean, inline: boolean) {
  return `<style>
*{box-sizing:border-box}
:host{display:block;container-type:inline-size;user-select:text}
body,main{margin:0;background:transparent;color:${colors.foreground};font:${fontSize}px/1.7 system-ui,sans-serif;overflow-wrap:anywhere}
main{--accent:${dark ? "#a4c7ff" : "#2459bd"};--muted:${colors.foregroundMuted};--line:${colors.border};border-top:1px solid var(--line)}
h1,h2,h3,p,ul{margin:0;padding:0}
h1,h2,h3,b{font-weight:600}
h1{font-size:1.85em;line-height:1.42;text-wrap:balance;white-space:pre-line}
h2{display:flex;align-items:center;gap:8px;font-size:1.23em;line-height:1.5;margin:1.55em 0 .85em}
h2 small{color:var(--muted);font-weight:400;font-size:.8em}
h3{font-size:1.2em;line-height:1.55;margin-bottom:6px}
svg{width:1.08em;height:1.08em;flex:none;color:var(--accent)}
time{white-space:nowrap;color:var(--muted);font-size:.92em;font-variant-numeric:tabular-nums}
p time{margin-inline-start:6px}
.cover{margin-top:1.5em;display:grid;align-items:center;grid-template-columns:minmax(0,1fr) auto;column-gap:1.5em}
.cover p{margin-top:.65em;font-size:1.05em}
.art{width:min(26cqi,14em);height:auto}
.journey small{margin-inline-start:auto}
.markers{display:flex;overflow-x:auto;scrollbar-width:thin;padding:3px 0;scroll-snap-type:x proximity}
.markers label{display:grid;position:relative;text-align:center;cursor:pointer;flex:1 0 5.3em;min-width:0;grid-template-rows:auto 20px auto;scroll-snap-align:center}
.markers input{position:absolute;inset:0;width:100%;height:100%;margin:0;cursor:pointer;opacity:0}
.markers b,.markers time{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.markers b{font-weight:400;padding:0 3px}
.markers.hours label{min-width:5.5em}
.markers i{display:flex;align-items:center;gap:5px;justify-content:center}
.markers i:before,.markers i:after{content:"";background:var(--line);height:2px;flex:1}
.markers label:first-child i:before,.markers label:last-child i:after{visibility:hidden}
.markers i span{width:8px;height:8px;border-radius:50%;background:var(--muted)}
.markers label:hover b,input:checked~b,input:checked~time{color:var(--accent);font-weight:600}
input:checked~i span{background:var(--accent);outline:2px solid var(--accent);outline-offset:2px}
.markers label:has(:focus-visible){outline:2px solid var(--accent);outline-offset:-2px;border-radius:5px}
.detail{display:grid;grid-template-rows:0fr;visibility:hidden;opacity:0;transition:grid-template-rows .18s ease,opacity .18s ease,visibility .18s}
.detail>div{min-height:0;overflow:hidden}
.detail section{border-inline-start:2px solid var(--accent);padding-inline-start:1em;margin-top:.85em}
.detail b,aside b{margin-inline-end:.55em}
.detail p+p,.body p+p,aside p+p{margin-top:.45em}
.detail .question b{color:${dark ? "#ffc475" : "#97510c"}}
@media(prefers-reduced-motion:reduce){.detail{transition:none}}
@supports not selector(:has(*)){.journey h2,.markers,.detail:not(.context){display:none}.context{grid-template-rows:1fr;visibility:visible;opacity:1}}
.section{border-bottom:1px solid var(--line);padding-bottom:.7em}
.story{display:flex;align-items:flex-start;gap:1.8em;margin-top:1.4em}
.story .body{flex:1;min-width:0}
aside{color:var(--muted);border-inline-start:1px solid var(--line);padding-inline-start:1.15em;flex:0 0 30%;min-width:0}
.story:has(h3:only-child){display:block}
aside b{color:var(--accent)}
.brief{margin-top:.8em}
.brief aside{margin-top:.45em}
.brief .body p{display:inline}
.brief .body p+p{margin-inline-start:.65em}
li{display:grid;grid-template-columns:minmax(5em,12%) 1fr auto;gap:12px;align-items:baseline;border-top:1px solid var(--line);padding:11px 0}
li b{font-weight:500;color:var(--muted)}
li:last-child{padding-bottom:0}
@${inline ? "container" : "media"} (max-width:600px){
.cover{column-gap:.5em;margin-top:1.1em}.cover div{display:contents}.cover p{grid-column:1/-1;font-size:1em}
.art{grid-column:2;grid-row:1;width:23cqi}
h1{font-size:1.4em}h2,h3{font-size:1.16em}
.markers label{flex-basis:max(44px,3.1em)}
.markers b{font-size:.94em}
.story{display:block}
aside{margin-top:.6em;padding-inline-start:.85em}
li{grid-template-columns:1fr auto;gap:4px}li span{grid-row:2;grid-column:1/-1}
}
@${inline ? "container" : "media"} (max-width:320px){.art{display:none}}
</style>`;
}

type Topic = ReturnType<typeof recapContent>["topics"][number];

export function meetingDocument(notes: MeetingNotes, data: MeetingRecap, fontSize: number, colors: Colors, copy: Copy, dark: boolean, inline = false) {
  const { overview } = notes;
  const { topics, actions } = recapContent(notes, data);
  const hours = data.elapsedMs >= 3600000;
  const format = (ms: number) => hours ? clock(ms) : clock(ms).replace(/^00:/, "");
  const stamp = (ms?: number) => ms === undefined ? "" : `<time>${format(ms)}</time>`;
  const art = overview?.illustration === "inventory" ? inventory : overview?.illustration === "document" ? documentArt : "";
  const hero = overview ? `<div class="cover"><div><h1>${escapeText(overview.headline)}</h1>
    <p>${escapeText(overview.summary)}${stamp(data.overviewMs)}</p></div>${art}</div>` : "";

  const label = (entry: Entry) => (entry.kind === "verify" ? copy.verify + " · " : "") + escapeText(entry.label);
  const paragraph = (entry: Entry) => `<p${entry.kind === "verify" ? ' class="question"' : ""}><b>${label(entry)}</b>${escapeText(entry.text)}${stamp(entry.ms)}</p>`;
  const timed = topics.filter((topic): topic is Topic & { at: number } =>
    topic.at !== undefined && topic.at <= data.elapsedMs && !!topic.points.length).sort((a, b) => a.at - b.at);
  const context = new Set<Topic>(timed.length > 1 ? timed.filter(topic => topic.layout === "timeline") : []);
  if (context.size === topics.length) context.clear();

  let timeline = "";
  if (timed.length > 1) {
    const markers = timed.map((topic, i) => {
      const name = escapeText(topic.heading);
      const caption = topic.marker ? escapeText(topic.marker) : name;
      const time = format(topic.at);
      return `<label title="${name}"><input type="radio" name="moment" id="m${i}" aria-controls="p${i}" aria-label="${name} · ${time}" ${i ? "" : "checked"}>
        <b>${caption}</b><i><span></span></i><time>${time}</time></label>`;
    }).join("");
    const rules = timed.map((_, i) => `.journey:has(#m${i}:checked) #p${i}`).join(",");
    const details = timed.map((topic, i) => `<div class="detail${context.has(topic) ? " context" : ""}" id="p${i}"><div><section>
      ${[...topic.points, ...topic.asides].map(paragraph).join("")}</section></div></div>`).join("");
    timeline = `<style>${rules}{grid-template-rows:1fr;visibility:visible;opacity:1}</style>
      <div class="journey"><h2>${icon("time")}${copy.timeline}<small>${copy.topics} · ${timed.length}</small></h2>
      <div class="markers${hours ? " hours" : ""}" role="radiogroup" aria-label="${copy.timeline}">${markers}</div>
      <div aria-live="polite">${details}</div></div>`;
  }

  const body = topics.filter(topic => !context.has(topic)).map((topic, i) => {
    const section = topic.section ?? (!i ? copy.highlights : undefined);
    const heading = section ? `<h2 class="section">${icon("topic")}${escapeText(section)}</h2>` : "";
    const title = escapeText(topic.heading);
    const side = topic.asides.length ? `<aside>${topic.asides.map(paragraph).join("")}</aside>` : "";
    const brief = topic.layout === "paragraph" && topic.points.length > 0;
    const points = topic.points.map((point, j) => {
      const lead = brief && !j ? title : point.label === topic.heading ? "" : escapeText(point.label);
      return `<p>${lead ? `<b>${lead}</b> ` : ""}${escapeText(point.text)}${stamp(point.ms)}</p>`;
    }).join("");
    return `${heading}<section class="${brief ? "brief" : "story"}">
      <div class="body">${brief ? "" : `<h3>${title}</h3>`}${points}</div>${side}</section>`;
  }).join("");
  const follow = actions.length ? `<h2>${icon("list")}${copy.actions}<small>${actions.length}</small></h2><ul>${actions.map(entry =>
    `<li><b>${label(entry)}</b><span>${escapeText(entry.text)}</span>${stamp(entry.ms)}</li>`).join("")}</ul>` : "";
  return `${styles(fontSize, colors, dark, inline)}<main>${hero}${timeline}${body}${follow}</main>`;
}
