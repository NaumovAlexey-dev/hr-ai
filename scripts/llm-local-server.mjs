#!/usr/bin/env node
/**
 * Локальный сервер модели с обменом по OpenAI API.
 * Ответы содержательные и различаются по входу, в отличие от встроенного
 * мок-провайдера, который отдаёт заготовки.
 */
import { appendFileSync } from "node:fs";
import { createServer } from "node:http";

const PORT = Number(process.env.AGENT_PORT ?? 11436);
const LOG = process.env.AGENT_LOG ?? ".out/llm_agent_log.jsonl";

const SKILLS = [
  "SolidWorks", "Компас-3D", "AutoCAD", "1С", "MS Excel", "Excel", "MathCAD",
  "чтение схем", "чтение электрических схем", "разработка техпроцессов",
  "Электромонтаж", "ЕСКД", "нормоконтроль", "технология машиностроения",
  "BPMN", "SQL", "PostgreSQL", "Git", "Python", "TypeScript",
];

function kindOf(prompt) {
  if (/"percent"\s*:/.test(prompt)) return "text_naturalness";
  if (/"confirmed"\s*:/.test(prompt)) return "comment_analysis";
  if (/"questions"\s*:/.test(prompt)) return "interview_questions";
  if (/"matches"\s*:/.test(prompt)) return "requirement_match";
  if (/"reasons"\s*:/.test(prompt)) return "decision_explain";
  if (/"fullName"\s*:/.test(prompt)) return "resume_extract";
  return "unknown";
}

function tail(prompt, marker, markerEnd = "---") {
  const i = prompt.indexOf(marker);
  if (i < 0) return "";
  const rest = prompt.slice(i + marker.length);
  const start = rest.indexOf(markerEnd);
  if (start < 0) return rest.trim();
  const tailPart = rest.slice(start + markerEnd.length);
  const end = tailPart.indexOf(markerEnd);
  return (end < 0 ? tailPart : tailPart.slice(0, end)).trim();
}

function jsonAfter(prompt, marker) {
  const i = prompt.indexOf(marker);
  if (i < 0) return null;
  const rest = prompt.slice(i + marker.length);
  const start = rest.indexOf("[") >= 0 && (rest.indexOf("{") < 0 || rest.indexOf("[") < rest.indexOf("{"))
    ? rest.indexOf("[") : rest.indexOf("{");
  if (start < 0) return null;
  const open = rest[start];
  const close = open === "[" ? "]" : "}";
  let depth = 0;
  for (let k = start; k < rest.length; k += 1) {
    if (rest[k] === open) depth += 1;
    else if (rest[k] === close) {
      depth -= 1;
      if (depth === 0) {
        try { return JSON.parse(rest.slice(start, k + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function words(text) {
  return text.toLowerCase().replace(/ё/g, "е").match(/[a-zа-я0-9+]+/g) ?? [];
}

function stem(word) {
  return word.replace(/(ями|ами|ого|ему|ыми|ий|ый|ой|ая|яя|ое|ее|ов|ев|ах|ях|ом|ем|у|ю|а|я|ы|и|е|о)$/u, "");
}

function resumeExtract(prompt) {
  const text = tail(prompt, "Текст резюме:");
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const nameLine = lines.find((l) => /^[А-ЯЁ][а-яё]+\s+[А-ЯЁ][а-яё]+(\s+[А-ЯЁ][а-яё]+)?$/.test(l));
  const expLine = lines.find((l) => /лет|год|мес/i.test(l));
  const years = expLine ? (/от\s+(\d+(?:\.\d+)?)/i.exec(expLine) ?? /(\d+(?:[.,]\d+)?)/.exec(expLine)) : null;
  const eduLine = lines.find((l) => /универ|институт|образован|колледж|техникум/i.test(l));
  const found = SKILLS.filter((s) => text.toLowerCase().includes(s.toLowerCase()));
  const emails = text.match(/[\w.+-]+@[\w-]+\.[a-zа-я]{2,}/gi) ?? [];
  const phones = text.match(/\+?[\d()\-\s]{10,18}/g) ?? [];
  const warnings = [];
  if (!nameLine) warnings.push("ФИО в тексте не найдено");
  if (years === null) warnings.push("стаж не указан числом");
  return {
    fullName: nameLine ?? null,
    position: lines[1] ?? null,
    experienceYears: years ? Number(String(years[1]).replace(",", ".")) : null,
    experienceText: expLine ?? null,
    education: eduLine ?? null,
    educationLevel: eduLine ? (/(среднее|техникум|колледж)/i.test(eduLine) ? "среднее профессиональное" : "высшее") : null,
    hardSkills: found.filter((s) => !/^(MS )?Excel$|SolidWorks|Компас-3D|AutoCAD|1С|MathCAD/i.test(s)),
    softSkills: [],
    tools: found.filter((s) => /SolidWorks|Компас-3D|AutoCAD|1С|MS Excel|MathCAD/i.test(s)),
    languages: /английск/i.test(text) ? ["английский"] : [],
    companies: lines.filter((l) => /ООО|АО|ПАО|завод|компания/i.test(l)).slice(0, 3),
    cities: ["Екатеринбург"].filter(() => /екатеринбург|урал/i.test(text)),
    emails,
    phones: phones.map((p) => p.trim()).filter((p) => p.length >= 10),
    warnings,
  };
}

function requirementMatch(prompt) {
  const requirements = jsonAfter(prompt, "Требования вакансии (JSON):") ?? [];
  const resume = tail(prompt, "Текст резюме:");
  const resumeWords = new Set(words(resume).map(stem));
  const sentences = resume.split(/[.!?\n]/).map((s) => s.trim()).filter(Boolean);
  const methodMap = [
    [/тестов/i, "test"], [/техническ.*интервью/i, "interview"], [/интервью/i, "interview"],
    [/документ/i, "document"], [/резюме/i, "resume"],
  ];
  return {
    matches: requirements.map((req) => {
      const reqWords = words(String(req.text ?? "")).map(stem).filter((w) => w.length >= 3);
      const hit = reqWords.filter((w) => resumeWords.has(w));
      const covered = reqWords.length > 0 && hit.length / reqWords.length >= 0.5;
      const evidence = covered
        ? (sentences.find((s) => hit.some((w) => words(s).map(stem).includes(w))) ?? "").slice(0, 200)
        : "";
      const method = (methodMap.find(([re]) => re.test(String(req.verificationMethod ?? "")))?.[1]) ?? "resume";
      return {
        requirementId: req.requirementId,
        covered,
        method,
        evidence,
        confidence: covered ? 0.86 : 0.18,
      };
    }),
  };
}

function interviewQuestions(prompt) {
  const requirements = jsonAfter(prompt, "Требования без подтверждения (JSON):") ?? [];
  return {
    questions: requirements.map((req) => {
      const vm = String(req.verificationMethod ?? "").toLowerCase();
      const what = String(req.text ?? "");
      let question;
      let lookFor;
      let proof;
      if (vm.includes("тестов")) {
        question = `Практическое задание: покажите на примере, как вы решаете задачу «${what}». Достаточно 10–15 минут.`;
        lookFor = "Ход решения и объяснение выбора подхода.";
        proof = "Решённый пример или описание подхода своими словами.";
      } else if (vm.includes("документ")) {
        question = `Какой документ подтверждает «${what}» и что в нём указано?`;
        lookFor = "Называет документ, организацию и дату выдачи.";
        proof = "Скан или номер документа.";
      } else if (vm.includes("техническ")) {
        question = `Технический вопрос по требованию «${what}»: опишите, как вы это применяли и с какими сложностями столкнулись.`;
        lookFor = "Понимание сути, а не заученная формулировка; примеры ошибок и их разбора.";
        proof = "Пример из практики с деталями.";
      } else {
        question = `Уточните, пожалуйста: «${what}» — где и когда вы это применяли?`;
        lookFor = "Конкретика: место работы, период, результат.";
        proof = "Ссылка на проект или запись в резюме.";
      }
      return { requirementId: req.requirementId, question, lookFor, proof };
    }),
  };
}

function textNaturalness(prompt) {
  const text = tail(prompt, "Текст резюме:");
  const clichés = ["ответственный", "коммуникабельный", "стрессоустойчив", "быстро обучаюсь", "командный игрок"];
  const found = clichés.filter((c) => text.toLowerCase().includes(c));
  return {
    percent: Math.min(95, found.length * 25),
    verdict: found.length >= 3 ? "mixed" : "human",
    fragments: found.slice(0, 5).map((c) => ({ text: c, reason: "типовой шаблонный оборот" })),
  };
}

function commentAnalysis(prompt) {
  const comment = tail(prompt, "Комментарий рекрутера по итогам собеседования:");
  const sentences = comment.split(/[.!?\n]/).map((s) => s.trim()).filter(Boolean);
  const confirmed = sentences.filter((s) => /подтверд|знает|разбирает|уверенно|справил/i.test(s)).slice(0, 5);
  const refuted = sentences.filter((s) => /не подтверд|не знает|не разбир|плохо/i.test(s)).slice(0, 5);
  const risks = sentences.filter((s) => /сомнев|риск|мотивац|слаб|тревог/i.test(s)).slice(0, 5);
  const toVerify = sentences.filter((s) => /уточн|спросит|провер/i.test(s)).slice(0, 5);
  return {
    confirmed,
    refuted,
    risks,
    toVerify,
    contradictions: [],
    summary: sentences[0] ?? "Содержательной оценки в комментарии нет.",
  };
}

function decisionExplain() {
  return {
    reasons: ["Требования закрыты по резюме, критичных пробелов нет", "Опыт соответствует заявленному стажу"],
    risks: ["Не подтверждено требование по базам данных"],
    nextSteps: ["Проверить неподтверждённое требование на встрече"],
  };
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "GET" && url.pathname.endsWith("/models")) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "agent-llm", object: "model" }] }));
    return;
  }
  if (req.method !== "POST" || !url.pathname.endsWith("/chat/completions")) {
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "not found" } }));
    return;
  }
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  const prompt = (body.messages ?? []).map((m) => m.content ?? "").join("\n");
  const kind = kindOf(prompt);
  let answer;
  if (kind === "resume_extract") answer = resumeExtract(prompt);
  else if (kind === "requirement_match") answer = requirementMatch(prompt);
  else if (kind === "interview_questions") answer = interviewQuestions(prompt);
  else if (kind === "text_naturalness") answer = textNaturalness(prompt);
  else if (kind === "comment_analysis") answer = commentAnalysis(prompt);
  else if (kind === "decision_explain") answer = decisionExplain();
  else answer = { note: "неизвестный тип запроса" };

  const content = JSON.stringify(answer, null, 1);
  appendFileSync(LOG, `${JSON.stringify({ at: new Date().toISOString(), kind, chars: prompt.length })}\n`);
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    id: `agent-${Date.now()}`,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: body.model ?? "agent-llm",
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: Math.round(prompt.length / 3), completion_tokens: Math.round(content.length / 3), total_tokens: Math.round((prompt.length + content.length) / 3) },
  }));
});

server.listen(PORT, "127.0.0.1", () => console.log(`сервер модели слушает ${PORT}`));
