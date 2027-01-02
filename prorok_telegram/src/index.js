import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import path from "node:path";
import { promisify } from "node:util";
import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";
import { registerDigestControls } from "./digest_ui.js";
import {
  candidatePage,
  candidateRoute,
  parseCandidateRoute,
} from "./candidate_ui.js";

const API_BASE = process.env.PROROK_API_BASE_URL || "http://127.0.0.1:18880";
const API_TOKEN = process.env.PROROK_API_TOKEN || "";
const CALLBACK_NAMESPACE = "prorok";
const EVENT_TOKEN_LENGTH = 12;
const GLOBAL_EVIDENCE_PAGE_SIZE = 5;
const EVENT_LIST_PAGE_SIZE = 8;
const EVENT_HISTORY_PAGE_SIZE = 5;
const DECISION_CLI = process.env.PROROK_DECISION_CLI || "/app/prorok/prorok_refresh_decision_cli.py";
const EVIDENCE_ASSESSMENT_CLI = process.env.PROROK_EVIDENCE_ASSESSMENT_CLI || "/app/prorok/prorok_evidence_assessment_cli.py";
const EVIDENCE_RECOMMENDATION_CLI = process.env.PROROK_EVIDENCE_RECOMMENDATION_CLI || "/app/prorok/prorok_evidence_recommendation_cli.py";
const DELETE_CLI = process.env.PROROK_DELETE_CLI || "/app/prorok/prorok_delete_cli.py";
const STATUS_CLI = process.env.PROROK_STATUS_CLI || "/app/prorok/prorok_event_status_cli.py";
const REFRESH_ALL_CLI = process.env.PROROK_REFRESH_ALL_CLI || "/app/prorok/prorok_refresh_all_dry_run_quiet.py";
const SCHEDULE_CLI = process.env.PROROK_SCHEDULE_CLI || "/app/prorok/prorok_schedule_cli.py";
const CANDIDATE_FORCE_CLI = process.env.PROROK_CANDIDATE_FORCE_CLI || "/app/prorok/prorok_candidate_force_cli.py";
const PROROK_DB_PATH = process.env.PROROK_DB_PATH || "/data/workspace/prorok/prorok.sqlite3";
const PYTHON_BIN = process.env.PROROK_PYTHON_BIN || "python3";
const CANDIDATE_REVIEW_CLI = "prorok/prorok_candidate_review_cli.py";
const PROROK_APP_CLI = process.env.PROROK_APP_CLI || "/app/prorok/prorok_app_tracking_cli.py";
const TRAJECTORY_EXPORT_CLI = process.env.PROROK_TRAJECTORY_EXPORT_CLI || "/app/prorok/prorok_trajectory_export.py";
const execFileAsync = promisify(execFile);
const CUSTOM_PROBABILITY_VALUES = [
  0, 5,
  10, 15, 20,
  25, 30, 35,
  40, 45, 50,
  55, 60, 65, 70, 75,
  80, 85, 90,
  95, 100,
];

function callbackValue(payload) {
  return `${CALLBACK_NAMESPACE}:${payload}`;
}

function eventToken(eventId) {
  return createHash("sha256").update(String(eventId)).digest("hex").slice(0, EVENT_TOKEN_LENGTH);
}

function textBlock(text) {
  return { type: "text", text };
}

function buttonsBlock(buttons) {
  return { type: "buttons", buttons };
}

function button(label, payload, style, reusable = true) {
  return {
    label,
    value: callbackValue(payload),
    ...(style ? { style } : {}),
    reusable,
  };
}

function mainPresentation() {
  return {
    title: "PROROK",
    tone: "info",
    blocks: [
      textBlock("Оберіть розділ керування прогнозами."),
      buttonsBlock([
        button("📊 Прогнози", "events", "primary"),
        button("🧾 Evidence", "evidence:all:0"),
        button("📥 Candidates", "candidates", "primary"),
      ]),
      buttonsBlock([
        button("🔄 Останнє оновлення", "refresh"),
        button("📋 Логи", "logs", "primary"),
      ]),
      buttonsBlock([
        button("🗂 Архів", "archive"),
        button("⚙️ Керування", "manage"),
      ]),
    ],
  };
}

async function apiGet(path) {
  if (!API_TOKEN) {
    throw new Error("PROROK_API_TOKEN is not configured");
  }
  const response = await fetch(`${API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${API_TOKEN}` },
  });
  if (!response.ok) {
    throw new Error(`PROROK API HTTP ${response.status}`);
  }
  return await response.json();
}

async function allEvents() {
  const data = await apiGet("/api/v1/events");
  return Array.isArray(data.items) ? data.items : [];
}

async function activeEvents() {
  const data = await apiGet("/api/v1/events?status=active");
  return Array.isArray(data.items) ? data.items : [];
}

async function archivedEvents() {
  const data = await apiGet("/api/v1/events?status=archived");
  return Array.isArray(data.items) ? data.items : [];
}

function eventStatusIcon(status) {
  if (status === "active") return "🟢";
  if (status === "paused") return "⏸";
  if (status === "resolved") return "✅";
  if (status === "archived") return "🗂";
  return "•";
}

async function resolveEventId(token, { activeOnly = false } = {}) {
  const items = activeOnly ? await activeEvents() : await allEvents();
  const matches = items.filter((event) => eventToken(event.event_id) === token);
  if (matches.length === 1) return String(matches[0].event_id);
  if (matches.length > 1) throw new Error("Event callback token collision");
  throw new Error(activeOnly ? "Event is no longer active or callback is stale" : "Event callback is stale");
}

function currentAssessmentLine(event) {
  const a = event.current_assessment;
  if (!a) return "Поточна оцінка: немає";
  const confidence = a.confidence ? ` · ${a.confidence}` : "";
  return `Поточна оцінка: ${a.probability_percent}%${confidence}`;
}

function shortText(value, max = 700) {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function evidenceDirectionLabel(direction) {
  if (direction === "indicator") return "🟢 indicator";
  if (direction === "counterindicator") return "🔴 counterindicator";
  return "⚪ neutral";
}

function statusTransitionLabel(fromStatus, toStatus) {
  if (fromStatus === "active" && toStatus === "paused") return "⏸ Поставити на паузу";
  if (fromStatus === "paused" && toStatus === "active") return "▶️ Відновити";
  if ((fromStatus === "active" || fromStatus === "paused") && toStatus === "archived") {
    return "🗂 Архівувати";
  }
  if (fromStatus === "archived" && toStatus === "active") return "♻️ Відновити як active";
  return `${fromStatus} → ${toStatus}`;
}

function allowedStatusTransitions(status) {
  if (status === "active") return [["paused", "primary"], ["archived", "danger"]];
  if (status === "paused") return [["active", "success"], ["archived", "danger"]];
  if (status === "archived") return [["active", "success"]];
  return [];
}

function telegramActorSnapshot(ctx) {
  const raw =
    ctx?.callback?.senderId ??
    ctx?.callback?.sender_id ??
    ctx?.callback?.from?.id ??
    ctx?.auth?.senderId ??
    ctx?.auth?.sender_id ??
    ctx?.senderId ??
    ctx?.sender_id ??
    ctx?.from?.id ??
    null;
  if (raw === null || raw === undefined || String(raw).trim() === "") {
    return "telegram:authorized";
  }
  return `telegram:${shortText(String(raw), 120)}`;
}

async function eventsPresentation() {
  const items = await activeEvents();
  const blocks = [textBlock(`Активні прогнози: ${items.length}`)];

  if (!items.length) {
    blocks.push(textBlock("Активних прогнозів немає."));
  } else {
    for (const event of items.slice(0, 12)) {
      const token = eventToken(event.event_id);
      blocks.push(
        buttonsBlock([
          button(
            `${event.current_assessment?.probability_percent ?? "—"}% · ${event.title}`.slice(0, 80),
            `event:${token}`,
          ),
        ]),
      );
    }
  }

  blocks.push(buttonsBlock([button("◀️ Назад", "home")]));
  return { title: "📊 Прогнози", tone: "neutral", blocks };
}

async function eventPresentation(eventId) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const current = data.current_assessment;
  const probability = current ? `${current.probability_percent}%` : "—";
  const confidence = current?.confidence || "—";
  const horizon = event.forecast_horizon || "—";
  const token = eventToken(event.event_id);
  const blocks = [
    textBlock(event.question),
    textBlock(
      [
        `Ймовірність: ${probability}`,
        `Впевненість: ${confidence}`,
        `Горизонт: ${horizon}`,
        `Статус: ${event.status}`,
        `Assessment: ${data.assessments?.length ?? 0}`,
        `Evidence: ${data.evidence?.length ?? 0}`,
      ].join("\n"),
    ),
  ];

  const detailButtons = [];
  if (event.status === "active") {
    detailButtons.push(button("🎯 Рекомендація", `recommendation:${token}`, "primary"));
  }
  detailButtons.push(
    button("🧾 Evidence", `event-evidence:${token}`),
    button("📈 Історія", `event-history:${token}`),
  );
  blocks.push(buttonsBlock(detailButtons));

  for (const [toStatus, style] of allowedStatusTransitions(event.status)) {
    blocks.push(
      buttonsBlock([
        button(
          statusTransitionLabel(event.status, toStatus),
          event.status === "paused" && toStatus === "active" ? `resume:${token}` : `status:${token}:${event.status}:${toStatus}`,
          style,
        ),
      ]),
    );
  }

  blocks.push(
    buttonsBlock([
      button("🗑 Видалити подію", `delete-event:${token}`, "danger"),
    ]),
  );

  const back =
    event.status === "archived"
      ? { label: "◀️ До архіву", payload: "archive" }
      : event.status === "active"
        ? { label: "◀️ До прогнозів", payload: "events" }
        : { label: "◀️ До керування", payload: "manage-events:0" };

  blocks.push(
    buttonsBlock([
      button(back.label, back.payload),
      button("🏠 Головне меню", "home"),
    ]),
  );

  return { title: event.title, tone: "neutral", blocks };
}

function recommendationStatusLabel(status) {
  if (status === "actionable") return "потребує рішення";
  if (status === "decided") return "рішення вже зафіксовано";
  if (status === "stale") return "застаріла";
  if (status === "no_change") return "зміна не рекомендована";
  return String(status || "невідомо");
}

async function recommendationPresentation(eventId) {
  const data = await apiGet(
    `/api/v1/events/${encodeURIComponent(eventId)}/latest-recommendation`,
  );
  const rec = data.recommendation;
  const token = eventToken(eventId);
  const blocks = [];

  if (!rec) {
    blocks.push(textBlock("Для цієї події валідної рекомендації поки немає."));
  } else {
    const decision = rec.decision;
    blocks.push(
      textBlock(
        [
          `Поточна оцінка: ${rec.current_probability ?? "—"}%`,
          `Рекомендація: ${rec.recommended_probability}%`,
          `Baseline: ${rec.baseline_probability}% · assessment #${rec.baseline_assessment_id}`,
          `Confidence рекомендації: ${rec.recommendation_confidence || "—"}`,
          rec.probability_delta !== null && rec.probability_delta !== undefined
            ? `Зміна: ${rec.probability_delta > 0 ? "+" : ""}${rec.probability_delta} п.п.`
            : null,
          rec.net_evidence_impact
            ? `Вплив evidence: ${rec.net_evidence_impact} · ${rec.net_evidence_direction || "—"}`
            : null,
          rec.baseline_incorporation
            ? `Враховано в baseline: ${rec.baseline_incorporation}`
            : null,
          rec.category_transition !== null && rec.category_transition !== undefined
            ? `Зміна категорії: ${rec.category_transition ? "так" : "ні"}`
            : null,
          `Статус: ${recommendationStatusLabel(rec.status)}`,
          rec.recommendation_reason
            ? `Причина: ${shortText(rec.recommendation_reason, 700)}`
            : null,
          rec.delta_justification
            ? `Чому саме ця оцінка: ${shortText(rec.delta_justification, 700)}`
            : null,
          decision
            ? `Рішення: ${decision.decision_type} → ${decision.selected_probability}% · ${decision.decided_at}`
            : null,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
    );

    const resultId = rec.refresh_event_result_id;
    try {
      const candidateData = await apiGet(
        `/api/v1/evidence/candidates?event_id=${encodeURIComponent(eventId)}&validation_state=accepted&sort=newest`,
      );
      const sourceCandidates = (Array.isArray(candidateData.items) ? candidateData.items : []).filter(
        (item) =>
          Number(item.refresh_event_result_id) === Number(resultId) &&
          item.url,
      );
      if (sourceCandidates.length) {
        const sourceLines = sourceCandidates.flatMap((item, index) => {
          const sourceLabel = shortText(item.source || item.title || `Джерело #${index + 1}`, 120);
          return [`${index + 1}. ${sourceLabel}`, item.url];
        });
        blocks.push(
          textBlock(
            ["Джерела Candidate Evidence:", "", ...sourceLines].join("\n"),
          ),
        );
      }
    } catch {
      // Recommendation remains usable even if candidate source lookup is unavailable.
    }

    if (rec.actionable) {
      blocks.push(
        buttonsBlock([
          button(
            `✅ Прийняти ${rec.recommended_probability}%`,
            `decision-accept:${token}:${resultId}`,
            "success",
          ),
          button(
            "✏️ Власна оцінка",
            `decision-custom:${token}:${resultId}`,
            "primary",
          ),
          button(
            `➖ Залишити ${rec.current_probability ?? rec.baseline_probability}%`,
            `decision-keep:${token}:${resultId}`,
          ),
        ]),
      );
    } else if (rec.can_keep_current) {
      const resultId = rec.refresh_event_result_id;
      blocks.push(
        buttonsBlock([
          button(
            `✅ Прийняти evidence · залишити ${rec.current_probability ?? rec.baseline_probability}%`,
            `decision-keep:${token}:${resultId}`,
            "success",
          ),
        ]),
      );
    } else if (rec.is_stale) {
      blocks.push(
        textBlock(
          "Ця рекомендація більше не може бути застосована: поточний official assessment вже відрізняється від baseline.",
        ),
      );
    }
  }

  blocks.push(
    buttonsBlock([
      button("◀️ До події", `event-any:${token}`),
      button("📊 До прогнозів", "events"),
    ]),
  );
  return { title: "🎯 Рекомендація", tone: "neutral", blocks };
}

async function loadDecisionRecommendation(eventId, expectedResultId, decisionType = null) {
  const data = await apiGet(
    `/api/v1/events/${encodeURIComponent(eventId)}/latest-recommendation`,
  );
  const rec = data.recommendation;

  if (!rec) {
    return { rec: null, problem: "Рекомендація більше недоступна." };
  }
  if (String(rec.refresh_event_result_id) !== String(expectedResultId)) {
    return {
      rec,
      problem: [
        "Ця кнопка належить до попередньої рекомендації.",
        `Було: refresh_event_result_id #${expectedResultId}`,
        `Зараз: refresh_event_result_id #${rec.refresh_event_result_id}`,
      ].join("\n"),
    };
  }
  const canApply =
    rec.actionable || (decisionType === "keep_current" && rec.can_keep_current);
  if (!canApply) {
    return {
      rec,
      problem: `Рекомендація зараз має статус: ${recommendationStatusLabel(rec.status)}.`,
    };
  }
  return { rec, problem: null };
}

async function runDecisionCli(refreshEventResultId, decisionType, probability = null) {
  const args = [
    DECISION_CLI,
    "--db",
    PROROK_DB_PATH,
    "apply",
    String(refreshEventResultId),
    "--decision",
    decisionType,
    "--source",
    "telegram",
  ];
  if (probability !== null && probability !== undefined) {
    args.push("--probability", String(probability));
  }

  return await execFileAsync(PYTHON_BIN, args, {
    timeout: 20000,
    maxBuffer: 64 * 1024,
    env: process.env,
  });
}

function decisionErrorText(error) {
  const stderr = String(error?.stderr || "").trim();
  const stdout = String(error?.stdout || "").trim();
  const message = stderr || stdout || String(error?.message || error);
  return shortText(message, 900);
}

async function appliedDecisionPresentation(eventId, expectedResultId, decisionType, probability = null) {
  const token = eventToken(eventId);
  const { rec, problem } = await loadDecisionRecommendation(
    eventId,
    expectedResultId,
    decisionType,
  );

  if (problem) {
    return {
      title: "PROROK · Рішення не застосовано",
      tone: "neutral",
      blocks: [
        textBlock(`${problem}\n\nЖодних змін не виконано.`),
        buttonsBlock([
          button("🎯 Актуальна рекомендація", `recommendation:${token}`, "primary"),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  }

  try {
    await runDecisionCli(expectedResultId, decisionType, probability);
  } catch (error) {
    return {
      title: "PROROK · Рішення не застосовано",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            "Deterministic decision CLI відхилив операцію.",
            decisionErrorText(error),
            "",
            "Якщо стан змінився паралельно, відкрийте актуальну рекомендацію ще раз.",
          ].join("\n"),
        ),
        buttonsBlock([
          button("🎯 Актуальна рекомендація", `recommendation:${token}`, "primary"),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  }

  const after = await apiGet(
    `/api/v1/events/${encodeURIComponent(eventId)}/latest-recommendation`,
  );
  const afterRec = after.recommendation;
  const decision = afterRec?.decision || null;

  return {
    title: "✅ PROROK · Рішення збережено",
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `refresh_event_result_id: #${expectedResultId}`,
          decision ? `Рішення: ${decision.decision_type}` : `Рішення: ${decisionType}`,
          `Обрана ймовірність: ${decision?.selected_probability ?? probability ?? rec.recommended_probability}%`,
          `Official forecast: ${afterRec?.current_probability ?? "—"}%`,
          decision?.assessment_id
            ? `Новий assessment: #${decision.assessment_id}`
            : "Новий assessment: не створювався",
          decision?.decided_at ? `Зафіксовано: ${decision.decided_at}` : null,
        ]
          .filter(Boolean)
          .join("\n"),
      ),
      buttonsBlock([
        button("🎯 Переглянути рекомендацію", `recommendation:${token}`),
        button("◀️ До події", `event-any:${token}`, "primary"),
      ]),
    ],
  };
}

async function customProbabilityPresentation(eventId, expectedResultId) {
  const token = eventToken(eventId);
  const { rec, problem } = await loadDecisionRecommendation(eventId, expectedResultId);

  if (problem) {
    return {
      title: "PROROK · Власна оцінка",
      tone: "neutral",
      blocks: [
        textBlock(`${problem}\n\nЖодних змін не виконано.`),
        buttonsBlock([button("🎯 Актуальна рекомендація", `recommendation:${token}`, "primary")]),
      ],
    };
  }

  const blocks = [
    textBlock(
      [
        `Поточна оцінка: ${rec.current_probability}%`,
        `Рекомендація: ${rec.recommended_probability}%`,
        "",
        "Оберіть власну оцінку. Після вибору буде окремий екран підтвердження.",
      ].join("\n"),
    ),
  ];

  for (let i = 0; i < CUSTOM_PROBABILITY_VALUES.length; i += 3) {
    const row = CUSTOM_PROBABILITY_VALUES.slice(i, i + 3).map((value) => {
      const prefix =
        value === rec.recommended_probability ? "⭐ " :
        value === rec.current_probability ? "• " :
        "";
      return button(
        `${prefix}${value}%`,
        `decision-custom-value:${token}:${expectedResultId}:${value}`,
      );
    });
    blocks.push(buttonsBlock(row));
  }

  blocks.push(
    buttonsBlock([
      button("◀️ До рекомендації", `recommendation:${token}`),
      button("🏠 Головне меню", "home"),
    ]),
  );

  return { title: "✏️ PROROK · Власна оцінка", tone: "neutral", blocks };
}

async function customProbabilityConfirmPresentation(eventId, expectedResultId, probability) {
  const token = eventToken(eventId);
  const { rec, problem } = await loadDecisionRecommendation(eventId, expectedResultId);

  if (problem) {
    return {
      title: "PROROK · Підтвердження",
      tone: "neutral",
      blocks: [
        textBlock(`${problem}\n\nЖодних змін не виконано.`),
        buttonsBlock([button("🎯 Актуальна рекомендація", `recommendation:${token}`, "primary")]),
      ],
    };
  }

  if (!CUSTOM_PROBABILITY_VALUES.includes(probability)) {
    throw new Error("Invalid PROROK custom probability value");
  }

  return {
    title: "PROROK · Підтвердження",
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `Поточний official forecast: ${rec.current_probability}%`,
          `Рекомендація системи: ${rec.recommended_probability}%`,
          `Ваша оцінка: ${probability}%`,
          "",
          `Після підтвердження буде створено новий official assessment ${probability}%.`,
        ].join("\n"),
      ),
      buttonsBlock([
        button(
          `✅ Підтвердити ${probability}%`,
          `decision-custom-apply:${token}:${expectedResultId}:${probability}`,
          "success",
        ),
        button("◀️ Змінити", `decision-custom:${token}:${expectedResultId}`),
      ]),
      buttonsBlock([button("❌ Скасувати", `recommendation:${token}`)]),
    ],
  };
}

function parseDecisionRoute(payload, prefix) {
  const raw = payload.slice(prefix.length);
  const [token, resultId, ...extra] = raw.split(":");
  if (!token || !resultId || extra.length || !/^\d+$/.test(resultId)) {
    throw new Error("Invalid PROROK decision callback payload");
  }
  return { token, resultId };
}

function parseCustomDecisionRoute(payload, prefix) {
  const raw = payload.slice(prefix.length);
  const [token, resultId, rawProbability, ...extra] = raw.split(":");
  if (
    !token ||
    !resultId ||
    !rawProbability ||
    extra.length ||
    !/^\d+$/.test(resultId) ||
    !/^\d+$/.test(rawProbability)
  ) {
    throw new Error("Invalid PROROK custom decision callback payload");
  }
  const probability = Number.parseInt(rawProbability, 10);
  if (!CUSTOM_PROBABILITY_VALUES.includes(probability)) {
    throw new Error("Unsupported PROROK custom probability value");
  }
  return { token, resultId, probability };
}

function parseStatusRoute(payload, prefix) {
  const raw = payload.slice(prefix.length);
  const [token, fromStatus, toStatus, ...extra] = raw.split(":");
  const validStatuses = ["active", "paused", "resolved", "archived"];
  if (
    !token ||
    !validStatuses.includes(fromStatus) ||
    !validStatuses.includes(toStatus) ||
    extra.length
  ) {
    throw new Error("Invalid PROROK status callback payload");
  }
  return { token, fromStatus, toStatus };
}

function parseEvidenceDeleteRoute(payload, prefix) {
  const raw = payload.slice(prefix.length);
  const [token, rawEvidenceId, ...extra] = raw.split(":");
  if (!token || !rawEvidenceId || extra.length || !/^\d+$/.test(rawEvidenceId)) {
    throw new Error("Invalid PROROK evidence delete callback payload");
  }
  return { token, evidenceId: Number.parseInt(rawEvidenceId, 10) };
}

function parseGlobalEvidenceDetailRoute(payload) {
  const raw = payload.slice("evidence-detail:".length);
  const [token, rawEvidenceId, filter, rawPage, ...extra] = raw.split(":");
  if (
    !token ||
    !rawEvidenceId ||
    !/^\d+$/.test(rawEvidenceId) ||
    !["all", "indicator", "counterindicator"].includes(filter) ||
    !rawPage ||
    !/^\d+$/.test(rawPage) ||
    extra.length
  ) {
    throw new Error("Invalid PROROK evidence detail callback payload");
  }
  return {
    token,
    evidenceId: Number.parseInt(rawEvidenceId, 10),
    filter,
    page: Number.parseInt(rawPage, 10),
  };
}

function parseCliKeyValues(stdout) {
  const result = {};
  for (const rawLine of String(stdout || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim();
    if (key) result[key] = value;
  }
  return result;
}

async function runStatusCli(eventId, fromStatus, toStatus, actorSnapshot) {
  return await execFileAsync(
    PYTHON_BIN,
    [
      STATUS_CLI,
      "--db",
      PROROK_DB_PATH,
      "set-status",
      String(eventId),
      "--from-status",
      fromStatus,
      "--to-status",
      toStatus,
      "--source",
      "telegram",
      "--actor",
      actorSnapshot,
    ],
    {
      timeout: 20000,
      maxBuffer: 64 * 1024,
      env: process.env,
    },
  );
}

async function runProrokAppShow(evidenceId) {
  const { stdout } = await execFileAsync(
    PYTHON_BIN,
    [PROROK_APP_CLI, "--db", PROROK_DB_PATH, "show", String(evidenceId)],
    { timeout: 20000, maxBuffer: 64 * 1024, env: process.env },
  );
  return parseCliKeyValues(stdout);
}

async function runProrokAppSet(evidenceId, state, actorSnapshot) {
  const args = [
    PROROK_APP_CLI, "--db", PROROK_DB_PATH,
    "set", String(evidenceId),
    "--state", state,
    "--source", "telegram",
  ];
  if (actorSnapshot) args.push("--actor", String(actorSnapshot));

  const { stdout } = await execFileAsync(
    PYTHON_BIN, args,
    { timeout: 20000, maxBuffer: 64 * 1024, env: process.env },
  );
  return parseCliKeyValues(stdout);
}

async function runDeleteCli(command, targetId, actorSnapshot) {
  return await execFileAsync(
    PYTHON_BIN,
    [
      DELETE_CLI,
      "--db",
      PROROK_DB_PATH,
      command,
      String(targetId),
      "--source",
      "telegram",
      "--actor",
      actorSnapshot,
    ],
    {
      timeout: 20000,
      maxBuffer: 64 * 1024,
      env: process.env,
    },
  );
}

async function loadEvidenceForDeletion(eventId, evidenceId) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const evidence = Array.isArray(data.evidence) ? data.evidence : [];
  const item = evidence.find((candidate) => Number(candidate.evidence_id) === Number(evidenceId)) || null;
  return { data, event, item };
}


const RESUME_REASONS = {
  initial: "Початкова оцінка користувача після аналізу опису події.",
  evidence: "Оцінка користувача на основі доступних evidence.",
  revised: "Переглянута оцінка користувача з урахуванням попереднього прогнозу.",
};
function parseResumeRoute(payload, prefix, count) {
  const parts = payload.slice(prefix.length).split(":");
  if (parts.length !== count || !/^[a-f0-9]{12}$/.test(parts[0])) throw new Error("Invalid resume callback");
  const probability = count > 1 ? Number(parts[1]) : null;
  if (count > 1 && (!/^\d+$/.test(parts[1]) || !CUSTOM_PROBABILITY_VALUES.includes(probability))) throw new Error("Invalid resume probability");
  if (count > 2 && !["low", "medium", "high"].includes(parts[2])) throw new Error("Invalid resume confidence");
  if (count > 3 && !Object.hasOwn(RESUME_REASONS, parts[3])) throw new Error("Invalid resume rationale");
  return { token: parts[0], probability, confidence: parts[2], reason: parts[3] };
}
async function resumeEventData(eventId) {
  const data = await apiGet("/api/v1/events/" + encodeURIComponent(eventId));
  const event = data.event;
  if (event.status !== "paused") return { event, data, problem: "Подія вже не має статусу paused. Жодних змін не виконано." };
  const missing = ["title", "question", "forecast_horizon", "decision_criteria"].filter((key) => !String(event[key] || "").trim());
  if (missing.length) return { event, data, problem: "Доповніть дані перед активацією: " + missing.join(", ") };
  return { event, data, problem: null };
}
function blockedResume(event, problem) {
  return { title: "PROROK · Відновлення недоступне", tone: "neutral",
    blocks: [textBlock(problem), buttonsBlock([button("◀️ До події", "event-any:" + eventToken(event.event_id))])] };
}
async function resumeProbabilityPresentation(eventId) {
  const { event, problem } = await resumeEventData(eventId);
  if (problem) return blockedResume(event, problem);
  const token = eventToken(eventId);
  const blocks = [textBlock("Оберіть official probability. Подія залишиться paused до остаточного підтвердження.")];
  for (let i = 0; i < CUSTOM_PROBABILITY_VALUES.length; i += 3) {
    blocks.push(buttonsBlock(CUSTOM_PROBABILITY_VALUES.slice(i, i + 3).map((value) =>
      button(value + "%", "resume-prob:" + token + ":" + value))));
  }
  blocks.push(buttonsBlock([button("❌ Скасувати", "event-any:" + token)]));
  return { title: "▶️ PROROK · Відновлення", tone: "neutral", blocks };
}
async function resumeConfidencePresentation(eventId, probability) {
  const { event, problem } = await resumeEventData(eventId);
  if (problem) return blockedResume(event, problem);
  const token = eventToken(eventId);
  return { title: "PROROK · Confidence", tone: "neutral",
    blocks: [textBlock("Ймовірність: " + probability + "%. Оберіть впевненість."),
      buttonsBlock(["low", "medium", "high"].map((c) => button(c, "resume-conf:" + token + ":" + probability + ":" + c))),
      buttonsBlock([button("◀️ Назад", "resume:" + token)])] };
}
async function resumeReasonPresentation(eventId, probability, confidence) {
  const { event, problem } = await resumeEventData(eventId);
  if (problem) return blockedResume(event, problem);
  const token = eventToken(eventId);
  return { title: "PROROK · Обґрунтування", tone: "neutral",
    blocks: [textBlock("Ймовірність: " + probability + "%; confidence: " + confidence + ". Оберіть підставу оцінки."),
      ...Object.entries(RESUME_REASONS).map(([key, value]) =>
        buttonsBlock([button(value, "resume-reason:" + token + ":" + probability + ":" + confidence + ":" + key)])),
      buttonsBlock([button("◀️ Назад", "resume-prob:" + token + ":" + probability)])] };
}
async function resumeConfirmPresentation(eventId, probability, confidence, reason) {
  const { event, data, problem } = await resumeEventData(eventId);
  if (problem) return blockedResume(event, problem);
  const token = eventToken(eventId);
  const previous = data.current_assessment?.probability_percent;
  return { title: "PROROK · Підтвердити відновлення", tone: "neutral",
    blocks: [textBlock("Подія: " + event.title + "\nСтатус: paused → active\nПопередня оцінка: " +
      (previous ?? "немає") + "%\nНова оцінка: " + probability + "%\nConfidence: " + confidence +
      "\nПідстава: " + RESUME_REASONS[reason] + "\nAssessment, status audit і активація будуть записані атомарно."),
      buttonsBlock([button("✅ Підтвердити та активувати", "resume-apply:" + token + ":" + probability + ":" + confidence + ":" + reason, "success")]),
      buttonsBlock([button("◀️ Змінити", "resume-conf:" + token + ":" + probability + ":" + confidence),
        button("❌ Скасувати", "event-any:" + token)])] };
}
async function appliedResumePresentation(eventId, probability, confidence, reason, ctx) {
  const { event, problem } = await resumeEventData(eventId);
  if (problem) return blockedResume(event, problem);
  const token = eventToken(eventId);
  try {
    const { stdout } = await execFileAsync(PYTHON_BIN,
      [STATUS_CLI, "--db", PROROK_DB_PATH, "resume-with-assessment", eventId,
        "--probability", String(probability), "--confidence", confidence,
        "--rationale", RESUME_REASONS[reason], "--source", "telegram",
        "--actor", telegramActorSnapshot(ctx)],
      { timeout: 20000, maxBuffer: 64 * 1024, env: process.env });
    const fields = parseCliKeyValues(stdout);
    return { title: "✅ PROROK · Подію відновлено", tone: "neutral",
      blocks: [textBlock("Статус: active\nOfficial probability: " + probability +
        "%\nAssessment: #" + fields.assessment_id + "\nStatus audit: #" + fields.status_change_id),
        buttonsBlock([button("◀️ До події", "event-any:" + token, "primary")])] };
  } catch (error) {
    return { title: "PROROK · Відновлення не виконано", tone: "neutral",
      blocks: [textBlock("Операцію відхилено. " + decisionErrorText(error)),
        buttonsBlock([button("◀️ До події", "event-any:" + token)])] };
  }
}

async function statusConfirmationPresentation(eventId, expectedStatus, targetStatus) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const token = eventToken(event.event_id);
  if (expectedStatus === "paused" && targetStatus === "active") return await resumeProbabilityPresentation(eventId);

  if (event.status !== expectedStatus) {
    return {
      title: "PROROK · Статус уже змінився",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            `Подія: ${event.title}`,
            `Очікувався статус: ${expectedStatus}`,
            `Поточний статус: ${event.status}`,
            "",
            "Стара кнопка більше не застосовується. Жодних змін не виконано.",
          ].join("\n"),
        ),
        buttonsBlock([button("◀️ До події", `event-any:${token}`, "primary")]),
      ],
    };
  }

  const transitions = allowedStatusTransitions(event.status).map(([status]) => status);
  if (!transitions.includes(targetStatus)) {
    throw new Error(`Unsupported PROROK status transition: ${event.status} -> ${targetStatus}`);
  }

  return {
    title: "PROROK · Підтвердження статусу",
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `Подія: ${event.title}`,
          `event_id: ${event.event_id}`,
          `Поточний статус: ${event.status}`,
          `Новий статус: ${targetStatus}`,
          "",
          targetStatus === "archived"
            ? "Подія буде прибрана з active/paused списків і з'явиться в архіві."
            : targetStatus === "paused"
              ? "Подія залишиться в системі, але не буде active."
              : "Подія знову стане active.",
          "Після підтвердження deterministic CLI змінить production DB та запише audit.",
        ].join("\n"),
      ),
      buttonsBlock([
        button(
          `✅ Підтвердити: ${expectedStatus} → ${targetStatus}`,
          `status-apply:${token}:${expectedStatus}:${targetStatus}`,
          "success",
        ),
      ]),
      buttonsBlock([button("❌ Скасувати", `event-any:${token}`)]),
    ],
  };
}

async function appliedStatusPresentation(eventId, expectedStatus, targetStatus, ctx) {
  if (expectedStatus === "paused" && targetStatus === "active") return await resumeProbabilityPresentation(eventId);
  const token = eventToken(eventId);
  const actor = telegramActorSnapshot(ctx);

  try {
    const { stdout } = await runStatusCli(
      eventId,
      expectedStatus,
      targetStatus,
      actor,
    );
    const fields = parseCliKeyValues(stdout);
    const after = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
    const event = after.event;

    return {
      title: "✅ PROROK · Статус змінено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            `Подія: ${event.title}`,
            `Було: ${expectedStatus}`,
            `Стало: ${event.status}`,
            `status_change_id: ${fields.status_change_id || "—"}`,
            `Час: ${fields.changed_at || event.updated_at || "—"}`,
            `Actor: ${fields.actor_snapshot || actor}`,
            fields.idempotent_replay === "true"
              ? "Повторне натискання: без нової зміни."
              : null,
          ].filter(Boolean).join("\n"),
        ),
        buttonsBlock([
          button("◀️ До події", `event-any:${token}`, "primary"),
          button("⚙️ До керування", "manage"),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK · Статус не змінено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            "Deterministic status CLI відхилив операцію.",
            decisionErrorText(error),
            "",
            "Жодної часткової зміни не повинно бути committed: CLI працює в одній SQLite transaction.",
          ].join("\n"),
        ),
        buttonsBlock([
          button("◀️ До події", `event-any:${token}`),
          button("⚙️ До керування", "manage"),
        ]),
      ],
    };
  }
}

async function eventDeleteConfirmationPresentation(eventId) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const token = eventToken(event.event_id);
  const assessmentCount = Array.isArray(data.assessments) ? data.assessments.length : 0;
  const evidenceCount = Array.isArray(data.evidence) ? data.evidence.length : 0;

  return {
    title: "⚠️ PROROK · Видалення події",
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `Подія: ${event.title}`,
          `event_id: ${event.event_id}`,
          `Assessment буде видалено: ${assessmentCount}`,
          `Evidence буде видалено: ${evidenceCount}`,
          "",
          "Це hard delete. Refresh/decision audit history зберігається за правилами schema v6, а сам факт видалення буде записано у deletion_audit.",
          "Натискання кнопки нижче одразу змінить production DB.",
        ].join("\n"),
      ),
      buttonsBlock([
        button("✅ Підтвердити видалення", `delete-event-apply:${token}`, "danger"),
        button("❌ Скасувати", `event-any:${token}`),
      ]),
    ],
  };
}

async function evidenceDeleteConfirmationPresentation(eventId, evidenceId) {
  const { event, item } = await loadEvidenceForDeletion(eventId, evidenceId);
  const token = eventToken(event.event_id);

  if (!item) {
    return {
      title: "PROROK · Evidence недоступний",
      tone: "neutral",
      blocks: [
        textBlock(`Evidence #${evidenceId} більше не існує в цій події. Жодних змін не виконано.`),
        buttonsBlock([
          button("◀️ До події", `event-any:${token}`),
          button("🏠 Головне меню", "home"),
        ]),
      ],
    };
  }

  const source = item.source || {};
  const sourceLabel = source.title || source.domain || source.url || "невідоме джерело";

  return {
    title: "⚠️ PROROK · Видалення evidence",
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `Evidence #${item.evidence_id}`,
          `Подія: ${event.title}`,
          `Напрям: ${item.direction}${item.strength ? ` · ${item.strength}` : ""}`,
          `Summary: ${shortText(item.summary, 500)}`,
          `Джерело: ${shortText(sourceLabel, 180)}`,
          "",
          "Буде видалено тільки цей evidence. Source збережеться. Факт видалення буде записано у deletion_audit.",
          "Натискання кнопки нижче одразу змінить production DB.",
        ].join("\n"),
      ),
      buttonsBlock([
        button(
          `✅ Видалити evidence #${item.evidence_id}`,
          `delete-evidence-apply:${token}:${item.evidence_id}`,
          "danger",
        ),
        button("❌ Скасувати", `event-any:${token}`),
      ]),
    ],
  };
}

async function appliedEventDeletePresentation(eventId, ctx) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const assessmentCount = Array.isArray(data.assessments) ? data.assessments.length : 0;
  const evidenceCount = Array.isArray(data.evidence) ? data.evidence.length : 0;
  const actor = telegramActorSnapshot(ctx);

  try {
    const { stdout } = await runDeleteCli("delete-event", eventId, actor);
    const fields = parseCliKeyValues(stdout);
    return {
      title: "✅ PROROK · Подію видалено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            `Подія: ${event.title}`,
            `event_id: ${eventId}`,
            `deletion_id: ${fields.deletion_id || "—"}`,
            `Assessment видалено: ${fields.assessment_count_deleted || assessmentCount}`,
            `Evidence видалено: ${fields.evidence_count_deleted || evidenceCount}`,
            `Sources збережено: ${fields.source_rows_preserved || "—"}`,
            `Actor: ${fields.actor_snapshot || actor}`,
          ].join("\n"),
        ),
        buttonsBlock([
          button("📊 До прогнозів", "events", "primary"),
          button("🏠 Головне меню", "home"),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK · Подію не видалено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            "Deterministic delete CLI відхилив операцію.",
            decisionErrorText(error),
            "",
            "Жоден частковий delete не повинен бути committed: CLI працює в одній SQLite transaction.",
          ].join("\n"),
        ),
        buttonsBlock([
          button("◀️ До події", `event-any:${eventToken(eventId)}`),
          button("🏠 Головне меню", "home"),
        ]),
      ],
    };
  }
}

async function appliedEvidenceDeletePresentation(eventId, evidenceId, ctx) {
  const { event, item } = await loadEvidenceForDeletion(eventId, evidenceId);
  const token = eventToken(eventId);

  if (!item) {
    return {
      title: "PROROK · Evidence не видалено",
      tone: "neutral",
      blocks: [
        textBlock(`Evidence #${evidenceId} більше не існує. Жодних змін не виконано.`),
        buttonsBlock([
          button("🧾 Evidence події", `event-evidence:${token}`),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  }

  const actor = telegramActorSnapshot(ctx);

  try {
    const { stdout } = await runDeleteCli("delete-evidence", evidenceId, actor);
    const fields = parseCliKeyValues(stdout);
    return {
      title: "✅ PROROK · Evidence видалено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            `Evidence #${evidenceId}`,
            `Подія: ${event.title}`,
            `deletion_id: ${fields.deletion_id || "—"}`,
            `Source збережено: #${fields.source_id_preserved || item.source?.source_id || "—"}`,
            `Actor: ${fields.actor_snapshot || actor}`,
          ].join("\n"),
        ),
        buttonsBlock([
          button("🧾 Evidence події", `event-evidence:${token}`, "primary"),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK · Evidence не видалено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            "Deterministic delete CLI відхилив операцію.",
            decisionErrorText(error),
            "",
            "Жоден частковий delete не повинен бути committed: CLI працює в одній SQLite transaction.",
          ].join("\n"),
        ),
        buttonsBlock([
          button("🧾 Evidence події", `event-evidence:${token}`),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  }
}

function parseEvidenceAssessmentRoute(payload, prefix, withProbability = false) {
  const raw = payload.slice(prefix.length);
  const parts = raw.split(":");
  if ((withProbability && parts.length !== 4) || (!withProbability && parts.length !== 3)) {
    throw new Error("Invalid PROROK evidence assessment callback payload");
  }
  const [token, evidenceRaw, baselineRaw, probabilityRaw] = parts;
  if (!token || !/^\d+$/.test(evidenceRaw) || !/^\d+$/.test(baselineRaw)) {
    throw new Error("Invalid PROROK evidence assessment callback payload");
  }
  const result = { token, evidenceId: Number(evidenceRaw), baselineAssessmentId: Number(baselineRaw) };
  if (withProbability) {
    const probability = Number(probabilityRaw);
    if (!CUSTOM_PROBABILITY_VALUES.includes(probability)) throw new Error("Invalid PROROK evidence assessment probability");
    result.probability = probability;
  }
  return result;
}

async function evidenceRecommendationPresentation(eventId,evidenceId,baselineAssessmentId){
  const token=eventToken(eventId);
  const before=await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const item=(before.evidence||[]).find((x)=>Number(x.evidence_id)===Number(evidenceId));
  const current=before.current_assessment;
  if(!item||!current||Number(current.assessment_id)!==Number(baselineAssessmentId)){
    return {title:"PROROK · Рекомендація недоступна",tone:"neutral",blocks:[textBlock("Evidence або baseline змінилися. Відкрийте evidence ще раз."),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`)])]};
  }
  let rec;
  try{
    const {stdout}=await execFileAsync(PYTHON_BIN,[EVIDENCE_RECOMMENDATION_CLI,"--db",PROROK_DB_PATH,eventId,String(evidenceId),"--output-json"],{timeout:200000,maxBuffer:128*1024,env:process.env});
    rec=JSON.parse(String(stdout||"").trim());
  }catch(error){
    return {title:"PROROK · Рекомендацію не отримано",tone:"neutral",blocks:[textBlock([decisionErrorText(error),"","Official forecast не змінено."].join("\n")),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`)])]};
  }
  const rid=Number(rec.evidence_assessment_recommendation_id);
  const recommended=Number(rec.recommended_probability);
  const baseline=Number(rec.baseline_probability);
  return {title:"🤖 PROROK · Рекомендація",tone:"neutral",blocks:[
    textBlock([`Evidence #${evidenceId}`,shortText(item.summary,500),`Поточний прогноз: ${baseline}% · Assessment #${baselineAssessmentId}`,`Рекомендація PROROK: ${recommended}%`,`Зміна: ${Number(rec.probability_delta)>0?"+":""}${rec.probability_delta} п.п.`,`Напрям / вплив: ${rec.net_evidence_direction} · ${rec.net_evidence_impact}`,`Враховано в baseline: ${rec.baseline_incorporation}`,`Зміна категорії: ${Number(rec.category_transition)?"так":"ні"}`,`Confidence: ${rec.recommendation_confidence}`,`Обґрунтування: ${shortText(rec.recommendation_rationale,700)}`,`Чому саме ця оцінка: ${shortText(rec.delta_justification,700)}`].join("\n")),
    buttonsBlock([button(`✅ Прийняти ${recommended}%`,`evidence-rec-apply:${token}:${evidenceId}:${baselineAssessmentId}:${rid}:${recommended}`,"success"),button("✏️ Обрати інше",`evidence-rec-custom:${token}:${evidenceId}:${baselineAssessmentId}:${rid}`,"primary"),button(`➖ Залишити ${baseline}%`,`evidence-rec-apply:${token}:${evidenceId}:${baselineAssessmentId}:${rid}:${baseline}`)]),
    buttonsBlock([button("◀️ До Evidence",`event-evidence:${token}`)])
  ]};
}

function parseEvidenceRecommendationRoute(payload,prefix,withProbability=false){
  const parts=payload.slice(prefix.length).split(":");
  if((withProbability&&parts.length!==5)||(!withProbability&&parts.length!==4)) throw new Error("Invalid PROROK evidence recommendation callback payload");
  const [token,evidenceRaw,baselineRaw,recommendationRaw,probabilityRaw]=parts;
  if(!token||![evidenceRaw,baselineRaw,recommendationRaw].every((x)=>/^\d+$/.test(x))) throw new Error("Invalid PROROK evidence recommendation callback payload");
  const result={token,evidenceId:Number(evidenceRaw),baselineAssessmentId:Number(baselineRaw),recommendationId:Number(recommendationRaw)};
  if(withProbability){const probability=Number(probabilityRaw); if(!CUSTOM_PROBABILITY_VALUES.includes(probability)) throw new Error("Invalid PROROK evidence recommendation probability"); result.probability=probability;}
  return result;
}

async function evidenceRecommendationCustomPresentation(eventId,evidenceId,baselineAssessmentId,recommendationId){
  const data=await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`); const current=data.current_assessment; const token=eventToken(eventId);
  if(!current||Number(current.assessment_id)!==Number(baselineAssessmentId)) return {title:"PROROK · Рекомендація застаріла",tone:"neutral",blocks:[textBlock("Поточний assessment вже змінився. Жодних змін не виконано."),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`)])]};
  const blocks=[textBlock([`Поточний прогноз: ${current.probability_percent}%`,"Оберіть власну оцінку:"].join("\n"))];
  for(let i=0;i<CUSTOM_PROBABILITY_VALUES.length;i+=3) blocks.push(buttonsBlock(CUSTOM_PROBABILITY_VALUES.slice(i,i+3).map(v=>button(`${v===current.probability_percent?"● ":""}${v}%`,`evidence-rec-apply:${token}:${evidenceId}:${baselineAssessmentId}:${recommendationId}:${v}`))));
  blocks.push(buttonsBlock([button("❌ Скасувати",`event-evidence:${token}`)])); return {title:"✏️ Власна оцінка",tone:"neutral",blocks};
}

async function appliedEvidenceRecommendationPresentation(eventId,evidenceId,baselineAssessmentId,recommendationId,probability,ctx){
  const token=eventToken(eventId); const args=[EVIDENCE_ASSESSMENT_CLI,"--db",PROROK_DB_PATH,eventId,String(evidenceId),"--baseline-assessment-id",String(baselineAssessmentId),"--probability",String(probability),"--source","telegram","--recommendation-id",String(recommendationId)];
  const actor=telegramActorSnapshot(ctx); if(actor) args.push("--actor",String(actor));
  try{await execFileAsync(PYTHON_BIN,args,{timeout:20000,maxBuffer:64*1024,env:process.env});}
  catch(error){return {title:"PROROK · Рішення не застосовано",tone:"neutral",blocks:[textBlock([decisionErrorText(error),"","Жодних змін не виконано."].join("\n")),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`)]) ]};}
  const after=await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  return {title:"✅ PROROK · Рішення збережено",tone:"neutral",blocks:[textBlock([`Evidence #${evidenceId}`,`Recommendation #${recommendationId}`,`Обрана ймовірність: ${probability}%`,`Official forecast: ${after.current_assessment?.probability_percent ?? probability}%`,`Assessment #${after.current_assessment?.assessment_id ?? "—"}`].join("\n")),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`),button("📈 Історія",`event-history:${token}`)])]};
}

async function evidenceAssessmentChoicePresentation(eventId, evidenceId, baselineAssessmentId) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const item = (data.evidence || []).find((x) => Number(x.evidence_id) === Number(evidenceId));
  const current = data.current_assessment;
  const token = eventToken(eventId);
  if (!item || !current || Number(current.assessment_id) !== Number(baselineAssessmentId)) {
    return { title: "PROROK · Переоцінка недоступна", tone: "neutral", blocks: [
      textBlock("Evidence або baseline змінилися. Відкрийте evidence ще раз."),
      buttonsBlock([button("🧾 Evidence події", `event-evidence:${token}`)])
    ]};
  }
  const blocks=[textBlock([`Evidence #${evidenceId}`, shortText(item.summary,500), `Поточний прогноз: ${current.probability_percent}% · Assessment #${current.assessment_id}`, "Оберіть нову оцінку:"].join("\n"))];
  for(let i=0;i<CUSTOM_PROBABILITY_VALUES.length;i+=3){
    blocks.push(buttonsBlock(CUSTOM_PROBABILITY_VALUES.slice(i,i+3).map(v=>button(`${v===current.probability_percent?"● ":""}${v}%`,`evidence-assess-value:${token}:${evidenceId}:${baselineAssessmentId}:${v}`))));
  }
  blocks.push(buttonsBlock([button("❌ Скасувати",`event-evidence:${token}`)]));
  return {title:"📊 Переоцінка за evidence",tone:"neutral",blocks};
}

async function evidenceAssessmentConfirmPresentation(eventId,evidenceId,baselineAssessmentId,probability){
  const data=await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const item=(data.evidence||[]).find((x)=>Number(x.evidence_id)===Number(evidenceId));
  const current=data.current_assessment; const token=eventToken(eventId);
  if(!item||!current||Number(current.assessment_id)!==Number(baselineAssessmentId)) return evidenceAssessmentChoicePresentation(eventId,evidenceId,baselineAssessmentId);
  const delta=probability-Number(current.probability_percent);
  return {title:"Підтвердити переоцінку",tone:"neutral",blocks:[
    textBlock([`Evidence #${evidenceId}`,shortText(item.summary,500),`Поточний прогноз: ${current.probability_percent}%`,`Новий прогноз: ${probability}%`,`Зміна: ${delta>0?"+":""}${delta} п.п.`,delta===0?"Evidence буде зафіксовано як оцінене без зміни прогнозу.":"Evidence буде зафіксовано як підстава зміни прогнозу."].join("\n")),
    buttonsBlock([button("✅ Застосувати",`evidence-assess-apply:${token}:${evidenceId}:${baselineAssessmentId}:${probability}`,"success"),button("◀️ Змінити",`evidence-assess:${token}:${evidenceId}:${baselineAssessmentId}`)]),
    buttonsBlock([button("❌ Скасувати",`event-evidence:${token}`)])
  ]};
}

async function appliedEvidenceAssessmentPresentation(eventId,evidenceId,baselineAssessmentId,probability,ctx){
  const token=eventToken(eventId);
  const args=[EVIDENCE_ASSESSMENT_CLI,"--db",PROROK_DB_PATH,eventId,String(evidenceId),"--baseline-assessment-id",String(baselineAssessmentId),"--probability",String(probability),"--source","telegram"];
  const actor=telegramActorSnapshot(ctx); if(actor) args.push("--actor",String(actor));
  try{ await execFileAsync(PYTHON_BIN,args,{timeout:20000,maxBuffer:64*1024,env:process.env}); }
  catch(error){ return {title:"PROROK · Переоцінку не застосовано",tone:"neutral",blocks:[textBlock([decisionErrorText(error),"","Жодних змін не виконано."].join("\n")),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`)])]}; }
  const after=await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  return {title:"✅ Прогноз оновлено",tone:"neutral",blocks:[textBlock([`Evidence #${evidenceId}`,`Новий прогноз: ${after.current_assessment?.probability_percent ?? probability}%`,`Assessment #${after.current_assessment?.assessment_id ?? "—"}`].join("\n")),buttonsBlock([button("🧾 Evidence події",`event-evidence:${token}`),button("📈 Історія",`event-history:${token}`)])]};
}

async function eventEvidencePresentation(eventId) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const evidence = Array.isArray(data.evidence) ? data.evidence : [];
  const token = eventToken(event.event_id);
  const blocks = [textBlock(`Evidence: ${evidence.length}`)];

  if (!evidence.length) {
    blocks.push(textBlock("Для цієї події evidence поки немає."));
  } else {
    for (const item of evidence.slice(0, 10)) {
      const source = item.source || {};
      const sourceLabel = source.title || source.domain || source.url || "невідоме джерело";
      blocks.push(
        textBlock(
          [
            `#${item.evidence_id} · ${item.direction}${item.strength ? ` · ${item.strength}` : ""}`,
            shortText(item.summary, 550),
            `Джерело: ${shortText(sourceLabel, 180)}`,
            `Дата: ${item.created_at || "—"}`,
            `Relevance: ${item.relevance ?? "—"} · Credibility: ${item.credibility ?? "—"}`,
          ].join("\n"),
        ),
      );
      const baselineId = data.current_assessment?.assessment_id;
      blocks.push(
        buttonsBlock([
          ...(baselineId ? [button(`🤖 #${item.evidence_id} · Отримати рекомендацію`, `evidence-rec:${token}:${item.evidence_id}:${baselineId}`, "primary"), button(`📊 #${item.evidence_id} · Переоцінити`, `evidence-assess:${token}:${item.evidence_id}:${baselineId}`)] : []),
          button(`🗑 Видалити evidence #${item.evidence_id}`, `delete-evidence:${token}:${item.evidence_id}`, "danger"),
        ]),
      );
    }
    if (evidence.length > 10) blocks.push(textBlock(`Показано 10 з ${evidence.length} evidence.`));
  }

  blocks.push(
    buttonsBlock([
      button("◀️ До події", `event-any:${token}`),
      button("📊 До прогнозів", "events"),
    ]),
  );
  return { title: `🧾 ${event.title}`, tone: "neutral", blocks };
}

async function eventHistoryPresentation(eventId, page = 0) {
  const data = await apiGet(`/api/v1/events/${encodeURIComponent(eventId)}`);
  const event = data.event;
  const assessments = Array.isArray(data.assessments) ? data.assessments : [];
  const token = eventToken(event.event_id);
  const maxPage = Math.max(0, Math.ceil(assessments.length / EVENT_HISTORY_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(Number(page) || 0, 0), maxPage);
  const start = safePage * EVENT_HISTORY_PAGE_SIZE;
  const pageItems = assessments.slice(start, start + EVENT_HISTORY_PAGE_SIZE);
  const blocks = [
    textBlock(`Assessment history: ${assessments.length} · сторінка ${safePage + 1}/${maxPage + 1}`),
  ];

  if (!pageItems.length) {
    blocks.push(textBlock("Історії оцінок поки немає."));
  } else {
    for (const item of pageItems) {
      const delta = item.delta_from_previous;
      const deltaText =
        delta === null || delta === undefined
          ? "—"
          : `${delta > 0 ? "+" : ""}${delta} п.п.`;
      blocks.push(
        textBlock(
          [
            `${item.assessed_at || "—"} · ${item.probability_percent}%`,
            `Δ: ${deltaText} · confidence: ${item.confidence || "—"}`,
            item.rationale ? `Причина: ${shortText(item.rationale, 420)}` : null,
          ].filter(Boolean).join("\n"),
        ),
      );
    }
  }

  const pager = [];
  if (safePage > 0) {
    pager.push(button("◀️ Попередня", `event-history:${token}:${safePage - 1}`));
  }
  if (safePage < maxPage) {
    pager.push(button("Наступна ▶️", `event-history:${token}:${safePage + 1}`));
  }
  if (pager.length) blocks.push(buttonsBlock(pager));

  blocks.push(
    buttonsBlock([
      button("◀️ До події", `event-any:${token}`),
      button("📊 До прогнозів", "events"),
    ]),
  );
  return { title: `📈 ${event.title}`, tone: "neutral", blocks };
}

async function collectGlobalEvidence() {
  const events = await allEvents();
  const details = await Promise.all(
    events.map(async (event) => {
      try {
        return await apiGet(`/api/v1/events/${encodeURIComponent(event.event_id)}`);
      } catch {
        return null;
      }
    }),
  );

  const rows = [];
  for (const detail of details.filter(Boolean)) {
    const event = detail.event;
    for (const item of Array.isArray(detail.evidence) ? detail.evidence : []) {
      rows.push({ event, item });
    }
  }

  rows.sort((a, b) => String(b.item.created_at || "").localeCompare(String(a.item.created_at || "")));
  return rows;
}

async function globalEvidenceDetailPresentation(eventId, evidenceId, filter = "all", page = 0) {
  const { data, event, item } = await loadEvidenceForDeletion(eventId, evidenceId);
  const currentAssessment = data.current_assessment;
  const token = eventToken(event.event_id);
  const safeFilter = ["all", "indicator", "counterindicator"].includes(filter) ? filter : "all";
  const safePage = Math.max(Number(page) || 0, 0);

  if (!item) {
    return {
      title: "🧾 Evidence недоступний",
      tone: "neutral",
      blocks: [
        textBlock(`Evidence #${evidenceId} більше не існує. Жодних змін не виконано.`),
        buttonsBlock([
          button("◀️ До evidence", `evidence:${safeFilter}:${safePage}`),
          button("◀️ До керування", "manage"),
        ]),
        buttonsBlock([button("🏠 Головне меню", "home")]),
      ],
    };
  }

  const source = item.source || {};
  const sourceLabel = source.title || source.domain || source.url || "невідоме джерело";

  let prorokApp;
  try {
    prorokApp = await runProrokAppShow(item.evidence_id);
  } catch (error) {
    return {
      title: "PROROK_APP · Стан недоступний",
      tone: "neutral",
      blocks: [
        textBlock(decisionErrorText(error)),
        buttonsBlock([
          button("◀️ До evidence", `evidence:${safeFilter}:${safePage}`),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  }

  const prorokAppState =
    prorokApp.state === "marked" ? "marked" : "unmarked";

  return {
    title: `🧾 Evidence #${item.evidence_id}`,
    tone: "neutral",
    blocks: [
      textBlock(
        [
          `Подія: ${event.title}`,
          `Напрям: ${evidenceDirectionLabel(item.direction)}${item.strength ? ` · ${item.strength}` : ""}`,
          `Summary: ${shortText(item.summary, 1100)}`,
          `Relevance: ${item.relevance ?? "—"}`,
          `Credibility: ${item.credibility ?? "—"}`,
          `Створено: ${item.created_at || "—"}`,
          `PROROK_APP: ${prorokAppState === "marked" ? "✅ внесено" : "⬜ не внесено"}`,
          "",
          `Джерело: ${shortText(sourceLabel, 300)}`,
          source.url ? `URL: ${source.url}` : null,
          source.published_at ? `Опубліковано: ${source.published_at}` : null,
          source.domain ? `Домен: ${source.domain}` : null,
        ].filter(Boolean).join("\n"),
      ),
      ...(currentAssessment?.assessment_id ? [
        buttonsBlock([button(`🤖 Отримати рекомендацію`, `evidence-rec:${token}:${item.evidence_id}:${currentAssessment.assessment_id}`, "primary")]),
        buttonsBlock([button(`📊 #${item.evidence_id} · Переоцінити`, `evidence-assess:${token}:${item.evidence_id}:${currentAssessment.assessment_id}`)]),
      ] : []),
      buttonsBlock([
        button(
          prorokAppState === "marked"
            ? "↩️ Зняти позначку PROROK_APP"
            : "📤 Внести до PROROK_APP",
          `prorok-app:${token}:${item.evidence_id}:${prorokAppState === "marked" ? "unmarked" : "marked"}:${safeFilter}:${safePage}`,
          prorokAppState === "marked" ? undefined : "success",
        ),
        button("↗️ Відкрити подію", `event-any:${token}`),
      ]),
      buttonsBlock([
        button(
          `🗑 Видалити #${item.evidence_id}`,
          `delete-evidence:${token}:${item.evidence_id}`,
          "danger",
        ),
      ]),
      buttonsBlock([
        button("◀️ До evidence", `evidence:${safeFilter}:${safePage}`),
        button("◀️ До керування", "manage"),
      ]),
      buttonsBlock([button("🏠 Головне меню", "home")]),
    ],
  };
}

function parseProrokAppRoute(payload) {
  const raw = payload.slice("prorok-app:".length);
  const [token, rawEvidenceId, state, filter, rawPage, ...extra] = raw.split(":");

  if (
    !token ||
    !/^\d+$/.test(rawEvidenceId || "") ||
    !["marked", "unmarked"].includes(state) ||
    !["all", "indicator", "counterindicator"].includes(filter) ||
    !/^\d+$/.test(rawPage || "") ||
    extra.length
  ) {
    throw new Error("Invalid PROROK_APP callback payload");
  }

  return {
    token,
    evidenceId: Number.parseInt(rawEvidenceId, 10),
    state,
    filter,
    page: Number.parseInt(rawPage, 10),
  };
}

async function appliedProrokAppPresentation(eventId, evidenceId, state, filter, page, ctx) {
  const token = eventToken(eventId);

  try {
    const result = await runProrokAppSet(
      evidenceId,
      state,
      telegramActorSnapshot(ctx),
    );

    return {
      title: state === "marked"
        ? "✅ PROROK_APP · Evidence внесено"
        : "↩️ PROROK_APP · Позначку знято",
      tone: "neutral",
      blocks: [
        textBlock([
          `Evidence #${evidenceId}`,
          `PROROK_APP: ${state === "marked" ? "✅ внесено" : "⬜ не внесено"}`,
          result.changed === "false"
            ? "Стан уже був таким — нового audit-запису не створено."
            : null,
        ].filter(Boolean).join("\n")),
        buttonsBlock([
          button(
            "🧾 Повернутися до Evidence",
            `evidence-detail:${token}:${evidenceId}:${filter}:${page}`,
            "primary",
          ),
          button("◀️ До події", `event-any:${token}`),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK_APP · Стан не змінено",
      tone: "neutral",
      blocks: [
        textBlock(decisionErrorText(error)),
        buttonsBlock([
          button(
            "🧾 Повернутися до Evidence",
            `evidence-detail:${token}:${evidenceId}:${filter}:${page}`,
          ),
        ]),
      ],
    };
  }
}

async function globalEvidencePresentation(filter = "all", page = 0) {
  const rows = await collectGlobalEvidence();
  const filtered = filter === "all" ? rows : rows.filter(({ item }) => item.direction === filter);
  const maxPage = Math.max(0, Math.ceil(filtered.length / GLOBAL_EVIDENCE_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(Number(page) || 0, 0), maxPage);
  const start = safePage * GLOBAL_EVIDENCE_PAGE_SIZE;
  const pageRows = filtered.slice(start, start + GLOBAL_EVIDENCE_PAGE_SIZE);
  const blocks = [
    textBlock(`Evidence: ${filtered.length} · сторінка ${safePage + 1}/${maxPage + 1}`),
    buttonsBlock([
      button(filter === "all" ? "✅ Усі" : "Усі", "evidence:all:0"),
      button(filter === "indicator" ? "✅ 🟢 Indicators" : "🟢 Indicators", "evidence:indicator:0"),
      button(
        filter === "counterindicator" ? "✅ 🔴 Counter" : "🔴 Counter",
        "evidence:counterindicator:0",
      ),
    ]),
  ];

  if (!pageRows.length) {
    blocks.push(textBlock("Evidence за цим фільтром немає."));
  } else {
    for (const { event, item } of pageRows) {
      const source = item.source || {};
      const sourceLabel = source.title || source.domain || source.url || "невідоме джерело";
      const token = eventToken(event.event_id);
      blocks.push(
        textBlock(
          [
            `#${item.evidence_id} · ${evidenceDirectionLabel(item.direction)}${item.strength ? ` · ${item.strength}` : ""}`,
            `Подія: ${shortText(event.title, 180)}`,
            shortText(item.summary, 420),
            `Джерело: ${shortText(sourceLabel, 180)}`,
            `Дата: ${item.created_at || "—"}`,
          ].join("\n"),
        ),
      );
      blocks.push(
        buttonsBlock([
          button(
            `🔎 #${item.evidence_id} · Деталі`,
            `evidence-detail:${token}:${item.evidence_id}:${filter}:${safePage}`,
          ),
          button(`🗑 #${item.evidence_id}`, `delete-evidence:${token}:${item.evidence_id}`, "danger"),
        ]),
      );
    }
  }

  const pager = [];
  if (safePage > 0) pager.push(button("◀️ Попередня", `evidence:${filter}:${safePage - 1}`));
  if (safePage < maxPage) pager.push(button("Наступна ▶️", `evidence:${filter}:${safePage + 1}`));
  if (pager.length) blocks.push(buttonsBlock(pager));
  blocks.push(
    buttonsBlock([
      button("◀️ До керування", "manage"),
      button("🏠 Головне меню", "home"),
    ]),
  );

  return { title: "🧾 Evidence", tone: "neutral", blocks };
}

function refreshOutcomeLabel(outcome) {
  if (outcome === "no_new_evidence") return "нових evidence немає";
  if (outcome === "new_evidence") return "знайдено нові evidence";
  if (outcome === "execution_failed") return "помилка виконання";
  if (outcome === "parse_failed") return "помилка обробки";
  return String(outcome || "невідомо");
}

async function latestRefreshPresentation() {
  const data = await apiGet("/api/v1/refresh/latest");
  const refresh = data.refresh;
  const results = Array.isArray(data.results) ? data.results : [];
  const blocks = [];

  if (!refresh) {
    blocks.push(textBlock("Історії refresh поки немає."));
  } else {
    blocks.push(
      textBlock(
        [
          `Refresh #${refresh.refresh_id} · ${refresh.status}`,
          `Початок: ${refresh.started_at || "—"}`,
          `Завершення: ${refresh.finished_at || "—"}`,
          `Перевірено подій: ${refresh.events_checked}`,
          `Подій з новими evidence: ${refresh.events_with_new_evidence}`,
          `Нових evidence: ${refresh.new_evidence_count}`,
          `Рекомендацій: ${refresh.recommendations_count}`,
          `Без зміни: ${refresh.no_change_count}`,
          `Помилок: ${refresh.error_count}`,
        ].join("\n"),
      ),
    );

    for (const item of results.slice(0, 8)) {
      const forecastLine =
        item.recommended_probability === null || item.recommended_probability === undefined
          ? `Прогноз: ${item.current_probability ?? item.baseline_probability ?? "—"}%`
          : `Прогноз: ${item.baseline_probability ?? "—"}% → ${item.recommended_probability}%`;
      const decisionLine = item.decision
        ? `Рішення: ${item.decision.decision_type} → ${item.decision.selected_probability}%`
        : null;
      blocks.push(
        textBlock(
          [
            shortText(item.event_title_snapshot || item.event_id || "Подія", 180),
            `Результат: ${refreshOutcomeLabel(item.outcome)}`,
            `Evidence: +${item.new_evidence_count} · 🟢 ${item.indicator_count} · 🔴 ${item.counterindicator_count}`,
            forecastLine,
            decisionLine,
          ].filter(Boolean).join("\n"),
        ),
      );
    }

    if (results.length > 8) {
      blocks.push(textBlock(`Показано 8 з ${results.length} результатів.`));
    }
  }

  blocks.push(
    buttonsBlock([
      button("↻ Оновити", "refresh"),
      button("🏠 Головне меню", "home"),
    ]),
  );
  return { title: "🔄 Останнє оновлення", tone: "neutral", blocks };
}

async function archivePresentation(page = 0) {
  const items = await archivedEvents();
  const maxPage = Math.max(0, Math.ceil(items.length / EVENT_LIST_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(Number(page) || 0, 0), maxPage);
  const start = safePage * EVENT_LIST_PAGE_SIZE;
  const pageItems = items.slice(start, start + EVENT_LIST_PAGE_SIZE);
  const blocks = [
    textBlock(`Архівних прогнозів: ${items.length} · сторінка ${safePage + 1}/${maxPage + 1}`),
  ];

  if (!pageItems.length) {
    blocks.push(textBlock("Архів порожній."));
  } else {
    for (const event of pageItems) {
      const token = eventToken(event.event_id);
      blocks.push(
        buttonsBlock([
          button(
            `${event.current_assessment?.probability_percent ?? "—"}% · ${event.title}`.slice(0, 80),
            `event-any:${token}`,
          ),
        ]),
      );
    }
  }

  const pager = [];
  if (safePage > 0) pager.push(button("◀️ Попередня", `archive:${safePage - 1}`));
  if (safePage < maxPage) pager.push(button("Наступна ▶️", `archive:${safePage + 1}`));
  if (pager.length) blocks.push(buttonsBlock(pager));
  blocks.push(buttonsBlock([button("🏠 Головне меню", "home")]));

  return { title: "🗂 Архів", tone: "neutral", blocks };
}

async function candidatesPresentation(page = 0) {
  const data = await apiGet("/api/v1/evidence/candidates?validation_state=accepted&sort=newest");
  const result = candidatePage(Array.isArray(data.items) ? data.items : [], page);
  const blocks = [
    textBlock(`Candidates, що очікують рішення: ${result.total} · сторінка ${result.page + 1}/${result.maxPage + 1}`),
  ];

  if (!result.items.length) {
    blocks.push(textBlock("Немає Candidate Evidence, що очікують рішення."));
  } else {
    for (const item of result.items) {
      blocks.push(
        buttonsBlock([
          button(
            `#${item.candidate_id} · ${shortText(item.event_title || item.event_id, 52)}`.slice(0, 80),
            candidateRoute(item.candidate_id),
            "primary",
          ),
        ]),
      );
    }
  }

  const pager = [];
  if (result.page > 0) pager.push(button("◀️ Попередня", `candidates:${result.page - 1}`));
  if (result.page < result.maxPage) pager.push(button("Наступна ▶️", `candidates:${result.page + 1}`));
  if (pager.length) blocks.push(buttonsBlock(pager));

  blocks.push(buttonsBlock([button("🏠 Головне меню", "home")]));
  return { title: "📥 Candidate Evidence", tone: "neutral", blocks };
}

async function candidatePresentation(candidateId) {
  const data = await apiGet("/api/v1/evidence/candidates?validation_state=accepted&sort=newest");
  const item = (Array.isArray(data.items) ? data.items : []).find(
    (candidate) => Number(candidate.candidate_id) === Number(candidateId),
  );

  if (!item || item.decision_type) {
    return {
      title: "Candidate недоступний",
      tone: "neutral",
      blocks: [
        textBlock("Candidate вже оброблений або більше не доступний."),
        buttonsBlock([button("◀️ До Candidates", "candidates")]),
      ],
    };
  }

  return {
    title: `📥 Candidate #${item.candidate_id}`,
    tone: "neutral",
    blocks: [
      textBlock([
        item.event_title || item.event_id,
        `${evidenceDirectionLabel(item.direction)}${item.strength ? ` · ${item.strength}` : ""}`,
        shortText(item.summary || item.title || "Без опису", 700),
        item.source ? `Джерело: ${item.source}` : null,
        item.url || null,
      ].filter(Boolean).join("\n")),
      buttonsBlock([
        button("🤖 Оцінити вплив", `candidate-rec:${item.candidate_id}`, "primary"),
      ]),
      buttonsBlock([
        button("◀️ До Candidates", "candidates"),
        button("🏠 Головне меню", "home"),
      ]),
    ],
  };
}

async function recommendationsPresentation() {
  const items = await activeEvents();
  const blocks = [textBlock(`Активні прогнози: ${items.length}`)];

  if (!items.length) {
    blocks.push(textBlock("Активних прогнозів немає."));
  } else {
    for (const [index, event] of items.entries()) {
      const number = index + 1;
      const token = eventToken(event.event_id);
      let recommendation = null;
      try {
        const data = await apiGet(
          `/api/v1/events/${encodeURIComponent(event.event_id)}/latest-recommendation`,
        );
        recommendation = data.recommendation || null;
      } catch {
        recommendation = null;
      }

      const current = event.current_assessment?.probability_percent;
      const currentText = current === null || current === undefined ? "—" : `${current}%`;

      if (!recommendation) {
        blocks.push(
          textBlock(
            [
              `${number}. ${shortText(event.title, 180)}`,
              `Поточна оцінка: ${currentText}`,
              "Рекомендація: немає",
            ].join("\n"),
          ),
        );
        blocks.push(
          buttonsBlock([
            button(
              `${number} · ↗️ ${shortText(event.title, 48)} — рекомендації немає`.slice(0, 80),
              `event-any:${token}`,
            ),
          ]),
        );
        continue;
      }

      const recommended = recommendation.recommended_probability;
      const recommendedText =
        recommended === null || recommended === undefined ? "—" : `${recommended}%`;
      const statusText = recommendationStatusLabel(recommendation.status);

      blocks.push(
        textBlock(
          [
            `${number}. ${shortText(event.title, 180)}`,
            `Поточна оцінка: ${currentText}`,
            `Рекомендація: ${recommendedText}`,
            `Статус: ${statusText}`,
          ].join("\n"),
        ),
      );

      const row = [
        button(
          `${number} · 🎯 ${shortText(event.title, 48)} — рекомендація ${recommendedText}`.slice(0, 80),
          `recommendation:${token}`,
          "primary",
        ),
      ];
      blocks.push(buttonsBlock(row));
    }
  }

  blocks.push(
    buttonsBlock([
      button("◀️ До керування", "manage"),
      button("🏠 Головне меню", "home"),
    ]),
  );

  return { title: "🎯 Рекомендації", tone: "neutral", blocks };
}

async function manualRefreshPresentation() {
  try {
    const { stdout = "" } = await execFileAsync(
      PYTHON_BIN,
      [
        REFRESH_ALL_CLI,
        "--trigger-source",
        "telegram",
        "--start-at",
        "2m",
        "--spacing-minutes",
        "3",
      ],
      {
        timeout: 60000,
        maxBuffer: 256 * 1024,
        env: process.env,
      },
    );

    const refreshId = stdout.match(/^refresh_id:\s*(\d+)/m)?.[1] || "—";
    const targets = stdout.match(/^targets:\s*(\d+)/m)?.[1] || "—";
    return {
      title: "🔄 Перевірку запущено",
      tone: "neutral",
      blocks: [
        textBlock(
          [
            `Refresh #${refreshId}`,
            `Активних подій: ${targets}`,
            "Перевірки заплановано тим самим PROROK pipeline, що використовується ранковим оновленням.",
          ].join("\n"),
        ),
        buttonsBlock([
          button("🔄 Останнє оновлення", "refresh", "primary"),
          button("◀️ До керування", "manage"),
        ]),
      ],
    };
  } catch (error) {
    const detail = [
      String(error?.stderr || ""),
      String(error?.stdout || ""),
      String(error?.message || error),
    ].join("\n");

    if (detail.includes("refresh already running")) {
      const running = detail.match(/refresh already running:\s*([^\n]+)/)?.[1] || "";
      return {
        title: "⏳ Перевірка вже виконується",
        tone: "neutral",
        blocks: [
          textBlock(
            running
              ? `Новий запуск не створено. Активний refresh: ${running}`
              : "Новий запуск не створено, оскільки попередній refresh ще виконується.",
          ),
          buttonsBlock([
            button("🔄 Останнє оновлення", "refresh", "primary"),
            button("◀️ До керування", "manage"),
          ]),
        ],
      };
    }

    throw error;
  }
}

async function scheduleCli(...args) {
  const { stdout } = await execFileAsync(PYTHON_BIN, [SCHEDULE_CLI, ...args], {
    timeout: 35000,
    maxBuffer: 32 * 1024,
    env: process.env,
  });
  return JSON.parse(stdout);
}

const SCHEDULE_LABELS = { daily: "Щодня", "3d": "Кожні 3 дні", "7d": "Кожні 7 днів", off: "Вимкнено" };

async function schedulePresentation() {
  const state = await scheduleCli("status");
  return {
    title: "🕒 Автоматичне оновлення PROROK",
    tone: "neutral",
    blocks: [
      textBlock(`Режим: ${SCHEDULE_LABELS[state.mode] || state.mode}\nCron: ${state.enabled ? "увімкнено" : "вимкнено"}\nНаступна перевірка: ${state.next_due || "не заплановано"}`),
      ...Object.entries(SCHEDULE_LABELS).map(([mode, label]) =>
        buttonsBlock([button(`${mode === state.mode ? "✅ " : ""}${label}`, `schedule-confirm:${mode}`)])),
      buttonsBlock([button("◀️ Керування", "manage")]),
    ],
  };
}

function scheduleConfirmPresentation(mode) {
  if (!Object.hasOwn(SCHEDULE_LABELS, mode)) throw new Error("Invalid schedule mode");
  return {
    title: "🕒 Підтвердження розкладу",
    tone: "warning",
    blocks: [
      textBlock(`Змінити автоматичне оновлення PROROK на: ${SCHEDULE_LABELS[mode]}? Ручні перевірки залишаться доступними.`),
      buttonsBlock([button("✅ Підтвердити", `schedule-apply:${mode}`, "primary", false)]),
      buttonsBlock([button("◀️ Скасувати", "schedule")]),
    ],
  };
}

async function scheduleApplyPresentation(mode) {
  if (!Object.hasOwn(SCHEDULE_LABELS, mode)) throw new Error("Invalid schedule mode");
  await scheduleCli("set", mode);
  return await schedulePresentation();
}

async function candidateForceCli(action, extra = []) {
  const { stdout } = await execFileAsync(PYTHON_BIN, [
    CANDIDATE_FORCE_CLI, "--db", PROROK_DB_PATH, action, ...extra,
  ], { timeout: 30000, maxBuffer: 256 * 1024, env: process.env });
  return JSON.parse(stdout.trim());
}

async function candidateForcePreviewPresentation() {
  const preview = await candidateForceCli("preview");
  const latest = await candidateForceCli("status");
  const busy = latest.status === "running" || latest.status === "starting";
  return {
    title: "⚡ Candidate Force",
    tone: "neutral",
    blocks: [
      textBlock([
        `Необроблених Candidate: ${preview.pending}`,
        "Кандидати з ненульовою рекомендованою зміною перейдуть до official Evidence.",
        "Кандидати з нульовою зміною будуть логічно відхилені зі збереженням історії.",
        "Помилки оцінювання не призводять до відхилення Candidate.",
        "Поточні прогнози не змінюються.",
        preview.temporal_ready === false
          ? "⚠️ Candidate Force недоступний до встановлення схеми v18 (журнал перевірок часу Evidence)." : "",
        busy ? "Інша пакетна операція вже виконується." : "",
      ].filter(Boolean).join("\n")),
      buttonsBlock([
        ...(!busy && preview.can_start && preview.pending > 0
          ? [button("⚡ Перевірити й підтвердити", "candidate-force-confirm", "primary")]
          : []),
        button("📊 Статус останнього запуску", "candidate-force-status"),
      ]),
      buttonsBlock([button("◀️ Керування", "manage")]),
    ],
  };
}

async function candidateForceConfirmPresentation() {
  const preview = await candidateForceCli("preview");
  if (!preview.can_start || preview.pending < 1) return await candidateForcePreviewPresentation();
  return {
    title: "⚡ Підтвердити Candidate Force",
    tone: "neutral",
    blocks: [
      textBlock(`Пакетна AI-оцінка ${preview.pending} Candidate може тривати кілька хвилин. Прийняті Candidate створять official Evidence, відхилені залишаться в аудиті. Прогнози не змінюються.\n\nПідтвердити запуск?`),
      buttonsBlock([
        button("✅ Запустити Candidate Force", "candidate-force-apply", "success", false),
        button("❌ Скасувати", "candidate-force"),
      ]),
    ],
  };
}

async function candidateForceApplyPresentation(ctx) {
  const actor = telegramActorSnapshot(ctx);
  const args = actor ? ["--actor", String(actor)] : [];
  const result = await candidateForceCli("start", args);
  return {
    title: "⚡ Candidate Force",
    tone: "neutral",
    blocks: [
      textBlock(result.status === "started"
        ? `Пакет запущено. ID: ${result.run_id}\nCandidate у черзі: ${result.pending}\nПеревіряй хід виконання через кнопку статусу.`
        : `Результат запуску: ${result.status || "невідомо"}`),
      buttonsBlock([button("📊 Перевірити статус", "candidate-force-status", "primary")]),
      buttonsBlock([button("◀️ Керування", "manage")]),
    ],
  };
}

async function candidateForceStatusPresentation() {
  const state = await candidateForceCli("status");
  const results = Array.isArray(state.results) ? state.results : [];
  return {
    title: "📊 Candidate Force · Статус",
    tone: "neutral",
    blocks: [
      textBlock(state.status === "never_run"
        ? "Пакетних запусків ще не було."
        : [
            `Run: ${state.run_id || "—"}`,
            `Стан: ${state.status || "—"}`,
            `Всього: ${state.total || 0} · Оцінено: ${state.evaluated || 0}`,
            `До Evidence: ${state.promoted || 0} · Відхилено: ${state.rejected || 0}`,
            `Пропущено: ${state.skipped || 0} · Помилки: ${state.failed || 0}`,
            `Початок: ${state.started_at || "—"}`,
            `Завершено: ${state.finished_at || "—"}`,
            ...results.filter((x) => x.result === "failed").slice(0, 5).map((x) =>
              `Помилка #${x.candidate_id}: ${shortText(x.error || "невідома", 140)}`),
          ].join("\n")),
      buttonsBlock([
        button("🔄 Оновити статус", "candidate-force-status"),
        button("◀️ До Candidate Force", "candidate-force"),
      ]),
    ],
  };
}

function managePresentation() {
  return {
    title: "⚙️ Керування",
    tone: "neutral",
    blocks: [
      textBlock(
        "Керування використовує deterministic PROROK operations. Видалення події або evidence завжди має окремий екран підтвердження.",
      ),
      buttonsBlock([button("🗂 Керування подіями", "manage-events:0", "primary")]),
      buttonsBlock([button("🧾 Керування evidence", "evidence:all:0")]),
      buttonsBlock([button("🎯 Рекомендації", "recommendations")]),
      buttonsBlock([button("🔄 Запустити перевірку", "refresh-run", "primary")]),
      buttonsBlock([button("🕒 Автоматичне оновлення", "schedule")]),
      buttonsBlock([button("⚡ Candidate Force", "candidate-force", "primary")]),
      buttonsBlock([button("🏠 Головне меню", "home")]),
    ],
  };
}

async function manageEventsPresentation(page = 0) {
  const items = await allEvents();
  const maxPage = Math.max(0, Math.ceil(items.length / EVENT_LIST_PAGE_SIZE) - 1);
  const safePage = Math.min(Math.max(Number(page) || 0, 0), maxPage);
  const start = safePage * EVENT_LIST_PAGE_SIZE;
  const pageItems = items.slice(start, start + EVENT_LIST_PAGE_SIZE);
  const blocks = [
    textBlock(`Подій: ${items.length} · сторінка ${safePage + 1}/${maxPage + 1}`),
  ];

  if (!pageItems.length) {
    blocks.push(textBlock("Подій немає."));
  } else {
    for (const event of pageItems) {
      const token = eventToken(event.event_id);
      blocks.push(
        buttonsBlock([
          button(
            `${eventStatusIcon(event.status)} ${event.current_assessment?.probability_percent ?? "—"}% · ${event.title}`.slice(0, 80),
            `event-any:${token}`,
          ),
        ]),
      );
    }
  }

  const pager = [];
  if (safePage > 0) pager.push(button("◀️ Попередня", `manage-events:${safePage - 1}`));
  if (safePage < maxPage) pager.push(button("Наступна ▶️", `manage-events:${safePage + 1}`));
  if (pager.length) blocks.push(buttonsBlock(pager));
  blocks.push(
    buttonsBlock([
      button("◀️ До керування", "manage"),
      button("🏠 Головне меню", "home"),
    ]),
  );

  return { title: "🗂 Керування подіями", tone: "neutral", blocks };
}


async function candidateRecommendationPresentation(candidateId) {
  const data = await apiGet(
    "/api/v1/evidence/candidates?validation_state=accepted&sort=newest",
  );
  const candidate = (Array.isArray(data.items) ? data.items : []).find(
    (item) => Number(item.candidate_id) === Number(candidateId),
  );

  if (!candidate || candidate.decision_type) {
    throw new Error(`Candidate #${candidateId} is no longer available`);
  }

  try {
    await execFileAsync(
      PYTHON_BIN,
      [
        "prorok/prorok_candidate_recommendation_cli.py",
        String(candidateId),
        "--db",
        PROROK_DB_PATH,
      ],
      {
        timeout: 200000,
        maxBuffer: 128 * 1024,
        env: process.env,
      },
    );

    const rec = await apiGet(
      `/api/v1/evidence/candidates/${candidateId}/recommendation`,
    );
    const delta = Number(rec.probability_delta);
    const recommendationId = Number(rec.candidate_assessment_recommendation_id);
    if (!Number.isInteger(recommendationId) || recommendationId <= 0) {
      throw new Error("Candidate recommendation id is missing");
    }

    return {
      title: "🤖 PROROK · Candidate recommendation",
      tone: "neutral",
      blocks: [
        textBlock([
          `Candidate #${candidateId}`,
          shortText(candidate.summary || candidate.title || "—", 500),
          "",
          `Поточний прогноз: ${rec.baseline_probability}%`,
          `Рекомендація PROROK: ${rec.recommended_probability}%`,
          `Зміна: ${delta > 0 ? "+" : ""}${delta} п.п.`,
          `Confidence: ${rec.recommendation_confidence}`,
          `Напрям / вплив: ${rec.net_evidence_direction} · ${rec.net_evidence_impact}`,
          "",
          `Обґрунтування: ${shortText(rec.recommendation_rationale, 700)}`,
          `Чому саме ця оцінка: ${shortText(rec.delta_justification, 700)}`,
          "",
          "Official evidence та forecast не змінено.",
        ].join("\n")),
        buttonsBlock([
          button("✅ Прийняти Candidate", `candidate-review:${candidateId}:${recommendationId}:accept`, "success"),
          button("❌ Відхилити Candidate", `candidate-review:${candidateId}:${recommendationId}:reject`),
        ]),
        buttonsBlock([
          button("◀️ До Candidate", `candidate:${candidateId}`),
          button("📥 До Candidates", "candidates"),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK · Рекомендацію не отримано",
      tone: "neutral",
      blocks: [
        textBlock([
          decisionErrorText(error),
          "",
          "Official evidence та forecast не змінено.",
        ].join("\n")),
        buttonsBlock([
          button("◀️ До Candidate", `candidate:${candidateId}`),
          button("📥 До Candidates", "candidates"),
        ]),
      ],
    };
  }
}


function parseCandidateReviewRoute(payload, prefix) {
  const parts = payload.slice(prefix.length).split(":");
  if (parts.length !== 3) {
    throw new Error("Invalid PROROK candidate review callback payload");
  }
  const [candidateRaw, recommendationRaw, decision] = parts;
  if (!/^\d+$/.test(candidateRaw) || !/^\d+$/.test(recommendationRaw) ||
      !["accept", "reject"].includes(decision)) {
    throw new Error("Invalid PROROK candidate review callback payload");
  }
  return {
    candidateId: Number(candidateRaw),
    recommendationId: Number(recommendationRaw),
    decision,
  };
}

async function candidateReviewConfirmPresentation(candidateId, recommendationId, decision) {
  const data = await apiGet(
    "/api/v1/evidence/candidates?validation_state=accepted&sort=newest",
  );
  const candidate = (Array.isArray(data.items) ? data.items : []).find(
    (item) => Number(item.candidate_id) === Number(candidateId),
  );

  if (!candidate || candidate.decision_type) {
    return {
      title: "PROROK · Candidate недоступний",
      tone: "neutral",
      blocks: [
        textBlock("Candidate вже оброблений або більше не доступний. Жодних змін не виконано."),
        buttonsBlock([button("📥 До Candidates", "candidates")]),
      ],
    };
  }

  const accepting = decision === "accept";

  return {
    title: accepting ? "Підтвердити Candidate" : "Підтвердити відхилення",
    tone: "neutral",
    blocks: [
      textBlock([
        `Candidate #${candidateId}`,
        shortText(candidate.summary || candidate.title || "—", 600),
        `Recommendation #${recommendationId}`,
        "",
        accepting
          ? "Candidate буде перенесено до official evidence."
          : "Candidate буде відхилено і не стане official evidence.",
        "Ця дія буде записана як review decision.",
      ].join("\n")),
      buttonsBlock([
        button(
          accepting ? "✅ Так, прийняти" : "❌ Так, відхилити",
          `candidate-review-apply:${candidateId}:${recommendationId}:${decision}`,
          accepting ? "success" : undefined,
        ),
        button("◀️ Скасувати", `candidate-rec:${candidateId}`),
      ]),
    ],
  };
}

async function appliedCandidateReviewPresentation(candidateId, recommendationId, decision, ctx) {
  const args = [
    CANDIDATE_REVIEW_CLI,
    "--db", PROROK_DB_PATH,
    "decide", String(candidateId), decision,
    "--recommendation-id", String(recommendationId),
    "--source", "telegram",
  ];

  const actor = telegramActorSnapshot(ctx);
  if (actor) args.push("--actor", String(actor));

  try {
    const { stdout } = await execFileAsync(PYTHON_BIN, args, {
      timeout: 20000,
      maxBuffer: 64 * 1024,
      env: process.env,
    });

    const fields = parseCliKeyValues(stdout);

    return {
      title: decision === "accept"
        ? "✅ PROROK · Candidate прийнято"
        : "✅ PROROK · Candidate відхилено",
      tone: "neutral",
      blocks: [
        textBlock([
          `Candidate #${candidateId}`,
          `Recommendation #${recommendationId}`,
          `Рішення: ${decision}`,
          decision === "accept"
            ? `Official evidence: #${fields.evidence_id || "—"}`
            : "Official evidence не створено.",
        ].join("\n")),
        buttonsBlock([
          button("📥 До Candidates", "candidates"),
          button("🏠 Головне меню", "home"),
        ]),
      ],
    };
  } catch (error) {
    return {
      title: "PROROK · Рішення не застосовано",
      tone: "neutral",
      blocks: [
        textBlock([
          decisionErrorText(error),
          "",
          "Жодних часткових змін не повинно бути committed.",
        ].join("\n")),
        buttonsBlock([
          button("◀️ До Candidate", `candidate:${candidateId}`),
          button("📥 До Candidates", "candidates"),
        ]),
      ],
    };
  }
}

async function sendLatestLogs(ctx, api) {
  const { stdout } = await execFileAsync(
    PYTHON_BIN,
    [TRAJECTORY_EXPORT_CLI, "--latest", "--full-refresh"],
    { maxBuffer: 1024 * 1024 },
  );
  const result = JSON.parse(stdout);
  const archivePath = String(result.archive_path || "");
  if (!archivePath) throw new Error("trajectory export did not return archive_path");

  const adapter = await api.runtime.channel.outbound.loadAdapter("telegram");
  if (!adapter?.sendMedia) throw new Error("Telegram media delivery is unavailable");

  await adapter.sendMedia({
    cfg: api.config,
    to: String(ctx.callback.chatId),
    text: `PROROK logs · refresh #${result.refresh_id} · ${result.manifest?.results?.length ?? 0} events`,
    mediaUrl: archivePath,
    mediaLocalRoots: [path.dirname(archivePath)],
    threadId: ctx.threadId,
    accountId: ctx.accountId,
  });
}

async function renderPayload(payload, ctx = null) {
  if (!payload || payload === "home") return mainPresentation();
  if (payload === "events") return await eventsPresentation();
  if (payload === "candidates") return await candidatesPresentation(0);
  if (payload.startsWith("candidates:")) {
    const page = Number(payload.slice("candidates:".length));
    return await candidatesPresentation(Number.isInteger(page) && page >= 0 ? page : 0);
  }
  if (payload.startsWith("candidate-review-apply:")) {
    const r = parseCandidateReviewRoute(payload, "candidate-review-apply:");
    return await appliedCandidateReviewPresentation(
      r.candidateId, r.recommendationId, r.decision, ctx,
    );
  }
  if (payload.startsWith("candidate-review:")) {
    const r = parseCandidateReviewRoute(payload, "candidate-review:");
    return await candidateReviewConfirmPresentation(
      r.candidateId, r.recommendationId, r.decision,
    );
  }
  if (payload.startsWith("candidate-rec:")) {
    const raw = payload.slice("candidate-rec:".length);
    if (!/^\d+$/.test(raw)) {
      throw new Error("Invalid PROROK candidate recommendation callback payload");
    }
    return await candidateRecommendationPresentation(Number(raw));
  }
  if (payload.startsWith("candidate:")) {
    return await candidatePresentation(parseCandidateRoute(payload));
  }
  if (payload.startsWith("evidence-rec-apply:")) {
    const r=parseEvidenceRecommendationRoute(payload,"evidence-rec-apply:",true); const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await appliedEvidenceRecommendationPresentation(eventId,r.evidenceId,r.baselineAssessmentId,r.recommendationId,r.probability,ctx);
  }
  if (payload.startsWith("evidence-rec-custom:")) {
    const r=parseEvidenceRecommendationRoute(payload,"evidence-rec-custom:",false); const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await evidenceRecommendationCustomPresentation(eventId,r.evidenceId,r.baselineAssessmentId,r.recommendationId);
  }
  if (payload.startsWith("evidence-rec:")) {
    const r=parseEvidenceAssessmentRoute(payload,"evidence-rec:",false); const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await evidenceRecommendationPresentation(eventId,r.evidenceId,r.baselineAssessmentId);
  }
  if (payload.startsWith("evidence-assess-apply:")) {
    const r=parseEvidenceAssessmentRoute(payload,"evidence-assess-apply:",true);
    const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await appliedEvidenceAssessmentPresentation(eventId,r.evidenceId,r.baselineAssessmentId,r.probability,ctx);
  }
  if (payload.startsWith("evidence-assess-value:")) {
    const r=parseEvidenceAssessmentRoute(payload,"evidence-assess-value:",true);
    const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await evidenceAssessmentConfirmPresentation(eventId,r.evidenceId,r.baselineAssessmentId,r.probability);
  }
  if (payload.startsWith("evidence-assess:")) {
    const r=parseEvidenceAssessmentRoute(payload,"evidence-assess:",false);
    const eventId=await resolveEventId(r.token,{activeOnly:true});
    return await evidenceAssessmentChoicePresentation(eventId,r.evidenceId,r.baselineAssessmentId);
  }
  if (payload.startsWith("prorok-app:")) {
    const { token, evidenceId, state, filter, page } = parseProrokAppRoute(payload);
    const eventId = await resolveEventId(token);
    return await appliedProrokAppPresentation(
      eventId, evidenceId, state, filter, page, ctx,
    );
  }
  if (payload.startsWith("evidence-detail:")) {
    const { token, evidenceId, filter, page } = parseGlobalEvidenceDetailRoute(payload);
    const eventId = await resolveEventId(token);
    return await globalEvidenceDetailPresentation(eventId, evidenceId, filter, page);
  }
  if (payload.startsWith("evidence:")) {
    const [, filter = "all", rawPage = "0"] = payload.split(":");
    const safeFilter = ["all", "indicator", "counterindicator"].includes(filter) ? filter : "all";
    return await globalEvidencePresentation(safeFilter, Number.parseInt(rawPage, 10) || 0);
  }
  if (payload.startsWith("resume-apply:")) {
    const r = parseResumeRoute(payload, "resume-apply:", 4);
    return await appliedResumePresentation(await resolveEventId(r.token), r.probability, r.confidence, r.reason, ctx);
  }
  if (payload.startsWith("resume-reason:")) {
    const r = parseResumeRoute(payload, "resume-reason:", 4);
    return await resumeConfirmPresentation(await resolveEventId(r.token), r.probability, r.confidence, r.reason);
  }
  if (payload.startsWith("resume-conf:")) {
    const r = parseResumeRoute(payload, "resume-conf:", 3);
    return await resumeReasonPresentation(await resolveEventId(r.token), r.probability, r.confidence);
  }
  if (payload.startsWith("resume-prob:")) {
    const r = parseResumeRoute(payload, "resume-prob:", 2);
    return await resumeConfidencePresentation(await resolveEventId(r.token), r.probability);
  }
  if (payload.startsWith("resume:")) {
    const r = parseResumeRoute(payload, "resume:", 1);
    return await resumeProbabilityPresentation(await resolveEventId(r.token));
  }
  if (payload.startsWith("status-apply:")) {
    const { token, fromStatus, toStatus } = parseStatusRoute(payload, "status-apply:");
    const eventId = await resolveEventId(token);
    return await appliedStatusPresentation(eventId, fromStatus, toStatus, ctx);
  }
  if (payload.startsWith("status:")) {
    const { token, fromStatus, toStatus } = parseStatusRoute(payload, "status:");
    const eventId = await resolveEventId(token);
    return await statusConfirmationPresentation(eventId, fromStatus, toStatus);
  }
  if (payload.startsWith("delete-event-apply:")) {
    const token = payload.slice("delete-event-apply:".length);
    if (!token || token.includes(":")) throw new Error("Invalid PROROK event delete callback payload");
    const eventId = await resolveEventId(token);
    return await appliedEventDeletePresentation(eventId, ctx);
  }
  if (payload.startsWith("delete-event:")) {
    const token = payload.slice("delete-event:".length);
    if (!token || token.includes(":")) throw new Error("Invalid PROROK event delete callback payload");
    const eventId = await resolveEventId(token);
    return await eventDeleteConfirmationPresentation(eventId);
  }
  if (payload.startsWith("delete-evidence-apply:")) {
    const { token, evidenceId } = parseEvidenceDeleteRoute(payload, "delete-evidence-apply:");
    const eventId = await resolveEventId(token);
    return await appliedEvidenceDeletePresentation(eventId, evidenceId, ctx);
  }
  if (payload.startsWith("delete-evidence:")) {
    const { token, evidenceId } = parseEvidenceDeleteRoute(payload, "delete-evidence:");
    const eventId = await resolveEventId(token);
    return await evidenceDeleteConfirmationPresentation(eventId, evidenceId);
  }
  if (payload.startsWith("recommendation:")) {
    const eventId = await resolveEventId(payload.slice("recommendation:".length), { activeOnly: true });
    return await recommendationPresentation(eventId);
  }
  if (payload.startsWith("decision-accept:")) {
    const { token, resultId } = parseDecisionRoute(payload, "decision-accept:");
    const eventId = await resolveEventId(token, { activeOnly: true });
    return await appliedDecisionPresentation(eventId, resultId, "accept_recommendation");
  }
  if (payload.startsWith("decision-custom-value:")) {
    const { token, resultId, probability } = parseCustomDecisionRoute(
      payload,
      "decision-custom-value:",
    );
    const eventId = await resolveEventId(token, { activeOnly: true });
    return await customProbabilityConfirmPresentation(eventId, resultId, probability);
  }
  if (payload.startsWith("decision-custom-apply:")) {
    const { token, resultId, probability } = parseCustomDecisionRoute(
      payload,
      "decision-custom-apply:",
    );
    const eventId = await resolveEventId(token, { activeOnly: true });
    return await appliedDecisionPresentation(
      eventId,
      resultId,
      "custom_probability",
      probability,
    );
  }
  if (payload.startsWith("decision-custom:")) {
    const { token, resultId } = parseDecisionRoute(payload, "decision-custom:");
    const eventId = await resolveEventId(token, { activeOnly: true });
    return await customProbabilityPresentation(eventId, resultId);
  }
  if (payload.startsWith("decision-keep:")) {
    const { token, resultId } = parseDecisionRoute(payload, "decision-keep:");
    const eventId = await resolveEventId(token, { activeOnly: true });
    return await appliedDecisionPresentation(eventId, resultId, "keep_current");
  }
  if (payload.startsWith("event-evidence:")) {
    const eventId = await resolveEventId(payload.slice("event-evidence:".length));
    return await eventEvidencePresentation(eventId);
  }
  if (payload.startsWith("event-history:")) {
    const parts = payload.slice("event-history:".length).split(":");
    const token = parts[0];
    const rawPage = parts[1] ?? "0";
    if (!token || parts.length > 2 || !/^\d+$/.test(rawPage)) {
      throw new Error("Invalid PROROK event-history callback payload");
    }
    const eventId = await resolveEventId(token);
    return await eventHistoryPresentation(eventId, Number.parseInt(rawPage, 10));
  }
  if (payload.startsWith("event-any:")) {
    const eventId = await resolveEventId(payload.slice("event-any:".length));
    return await eventPresentation(eventId);
  }
  if (payload.startsWith("event:")) {
    const eventId = await resolveEventId(payload.slice("event:".length), { activeOnly: true });
    return await eventPresentation(eventId);
  }
  if (payload === "refresh-run") return await manualRefreshPresentation();
  if (payload === "logs") return mainPresentation();
  if (payload === "refresh") return await latestRefreshPresentation();
  if (payload === "archive") return await archivePresentation(0);
  if (payload.startsWith("archive:")) {
    const rawPage = payload.slice("archive:".length);
    if (!/^\d+$/.test(rawPage)) throw new Error("Invalid PROROK archive page");
    return await archivePresentation(Number.parseInt(rawPage, 10));
  }
  if (payload === "manage") return managePresentation();
  if (payload === "candidate-force") return await candidateForcePreviewPresentation();
  if (payload === "candidate-force-confirm") return await candidateForceConfirmPresentation();
  if (payload === "candidate-force-apply") return await candidateForceApplyPresentation(ctx);
  if (payload === "candidate-force-status") return await candidateForceStatusPresentation();
  if (payload === "schedule") return await schedulePresentation();
  if (payload.startsWith("schedule-confirm:")) return scheduleConfirmPresentation(payload.slice("schedule-confirm:".length));
  if (payload.startsWith("schedule-apply:")) return await scheduleApplyPresentation(payload.slice("schedule-apply:".length));
  if (payload === "recommendations") return await recommendationsPresentation();
  if (payload.startsWith("manage-events:")) {
    const rawPage = payload.slice("manage-events:".length);
    if (!/^\d+$/.test(rawPage)) throw new Error("Invalid PROROK manage-events page");
    return await manageEventsPresentation(Number.parseInt(rawPage, 10));
  }
  return mainPresentation();
}

export default definePluginEntry({
  id: "prorok-telegram",
  name: "PROROK Telegram Control UI",
  description: "Deterministic native Telegram control surface for PROROK.",
  register(api) {
    registerDigestControls(api);
    api.registerCommand({
      name: "prorok",
      description: "Open the PROROK control menu.",
      acceptsArgs: true,
      requireAuth: true,
      channels: ["telegram"],
      handler: async (ctx) => {
        const raw = String(ctx?.args || "").trim();
        if (!raw) return { text: "PROROK", presentation: mainPresentation() };
        const parts = raw.split(/\s+/);
        if (parts[0] === "schedule") {
          if (parts.length === 1) return { text: "PROROK", presentation: await schedulePresentation() };
          if (parts.length === 2 && Object.hasOwn(SCHEDULE_LABELS, parts[1])) {
            return { text: "PROROK", presentation: scheduleConfirmPresentation(parts[1]) };
          }
          return { text: "Використання: /prorok schedule [daily|3d|7d|off]" };
        }
        // Preserve legacy deterministic /prorok command handling.
        const { stdout } = await execFileAsync(PYTHON_BIN, [
          "/app/prorok/prorok_router.py", raw,
        ], { timeout: 35000, maxBuffer: 128 * 1024, env: process.env });
        return { text: stdout.trim() || "PROROK: виконано." };
      },
    });

    api.registerInteractiveHandler({
      channel: "telegram",
      namespace: CALLBACK_NAMESPACE,
      handler: async (ctx) => {
        if (!ctx?.auth?.isAuthorizedSender) {
          await ctx.respond.reply({ text: "PROROK: доступ заборонено." });
          return { handled: true };
        }

        try {
          if (ctx.callback.payload === "logs") {
            await sendLatestLogs(ctx, api);
            await ctx.respond.reply({ text: "📋 Логи надіслано файлом." });
            return { handled: true };
          }
          const presentation = await renderPayload(ctx.callback.payload, ctx);
          const text = presentation.title || "PROROK";
          const buttons = presentation.blocks
            .filter((block) => block.type === "buttons")
            .map((block) =>
              block.buttons
                .filter((item) => item.value)
                .map((item) => ({
                  text: item.label,
                  callback_data: item.value,
                  ...(item.style === "danger" || item.style === "success" || item.style === "primary"
                    ? { style: item.style }
                    : {}),
                })),
            );
          const body = presentation.blocks
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("\n\n");
          await ctx.respond.editMessage({ text: body ? `${text}\n\n${body}` : text, buttons });
        } catch (error) {
          const errorText = String(error);
          if (!errorText.includes("message is not modified")) {
            await ctx.respond.reply({ text: `PROROK error: ${errorText.slice(0, 400)}` });
          }
        }
        return { handled: true };
      },
    });
  },
});