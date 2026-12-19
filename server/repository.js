import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { applyListeningHouseActivityPreset, db } from "./db.js";
import {
  addMinutes,
  compactScheduleAfterFinalStatus,
  getActivityBounds,
  isWithinWorkday,
  parseStoredDate,
  rebalanceWaitingSchedule,
  repairScheduleAfterMove,
  roundUpToFiveMinutes,
  scheduleActivities
} from "./scheduler.js";
import { createWorkbookBuffer } from "./xlsx.js";
import {
  buildActivityTranslations,
  buildScheduledActivityTranslations,
  normalizeActivityName
} from "../shared/activityTranslations.js";
import {
  DEFAULT_KIOSK_CUSTOMIZATION,
  KIOSK_COLOR_KEYS,
  KIOSK_CUSTOMIZATION_KEYS,
  normalizeKioskColor
} from "../shared/kioskCustomization.js";

const ACTIVE_STATUSES = ["active"];
const DASHBOARD_ITEM_STATUSES = ["Waiting", "In Progress"];
const VALID_STATUSES = new Set(["Waiting", "In Progress", "Completed", "Skipped"]);
const FINAL_STATUSES = new Set(["Completed", "Skipped"]);
const SIGN_IN_TYPES = new Set(["sign_in", "sign_up"]);
const PIN_HASH_ITERATIONS = 100000;
const KIOSK_COLOR_KEY_SET = new Set(KIOSK_COLOR_KEYS);
const KIOSK_CUSTOMIZATION_KEY_SET = new Set(KIOSK_CUSTOMIZATION_KEYS);
const NETWORK_URL_KEYS = new Set(["preferred_local_url", "public_base_url"]);
const INVENTOR_CONTACT_KEYS = new Set([
  "inventor_contact_phone",
  "inventor_contact_email",
  "inventor_contacts"
]);
const ADMIN_SECTION_PERMISSION_KEYS = [
  "admin_excel",
  "admin_customization",
  "admin_activities",
  "admin_it",
  "admin_users"
];
const TV_LEAD_MINUTES = 10;
const LOCAL_DATE_FORMATTER = new Intl.DateTimeFormat([], {
  year: "numeric",
  month: "long",
  day: "numeric"
});
const LOCAL_DATE_TIME_FORMATTER = new Intl.DateTimeFormat([], {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "numeric",
  minute: "2-digit"
});
const LOCAL_TIME_FORMATTER = new Intl.DateTimeFormat([], {
  hour: "numeric",
  minute: "2-digit"
});
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, "..");
const exportDirectory = path.resolve(
  process.env.EXPORTS_PATH || path.join(projectRoot, "data", "exports")
);

function rows(statement, params = []) {
  return db.prepare(statement).all(...params);
}

function one(statement, params = []) {
  return db.prepare(statement).get(...params);
}

function getSettingValue(key) {
  return one("SELECT value FROM settings WHERE key = ?", [key])?.value || "";
}

function setSettingValue(key, value) {
  db.prepare(
    `INSERT INTO settings (key, value, updated_at)
     VALUES (?, ?, CURRENT_TIMESTAMP)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = CURRENT_TIMESTAMP`
  ).run(key, String(value ?? ""));
}

function normalizeSettingValue(key, value) {
  if (key === "workday_start" || key === "workday_end") {
    const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
    if (!match) return key === "workday_start" ? "08:00" : "16:00";
    const hours = Math.min(23, Math.max(0, Number(match[1])));
    const minutes = Math.min(59, Math.max(0, Number(match[2])));
    return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
  }
  if (KIOSK_COLOR_KEY_SET.has(key)) {
    return normalizeKioskColor(value, DEFAULT_KIOSK_CUSTOMIZATION[key]);
  }
  if (KIOSK_CUSTOMIZATION_KEY_SET.has(key)) {
    return String(value || "")
      .trim()
      .slice(0, 260);
  }
  if (key === "network_mode") {
    return String(value || "").toLowerCase() === "public" ? "public" : "local";
  }
  if (NETWORK_URL_KEYS.has(key)) {
    return String(value || "")
      .trim()
      .slice(0, 300);
  }
  if (INVENTOR_CONTACT_KEYS.has(key)) {
    if (key === "inventor_contacts") {
      return JSON.stringify(normalizeInventorContacts(value));
    }
    if (key === "inventor_contact_phone") {
      return normalizeInventorPhone(value);
    }
    return normalizeInventorEmail(value);
  }
  return value;
}

function cleanText(value, maxLength = 160) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, maxLength);
}

function normalizeInventorPhone(value) {
  return String(value || "")
    .replace(/[^\d()+\-. xX]/g, "")
    .trim()
    .slice(0, 40);
}

function normalizeInventorEmail(value) {
  return cleanText(value, 160).toLowerCase();
}

function parseInventorContacts(value) {
  if (!value) return [];
  if (Array.isArray(value)) return value;
  if (typeof value === "object") {
    return Array.isArray(value.contacts) ? value.contacts : [value];
  }
  try {
    const parsed = JSON.parse(String(value));
    if (Array.isArray(parsed)) return parsed;
    if (parsed && typeof parsed === "object") {
      return Array.isArray(parsed.contacts) ? parsed.contacts : [parsed];
    }
  } catch {
    return [];
  }
  return [];
}

function normalizeInventorContacts(value) {
  return parseInventorContacts(value)
    .slice(0, 12)
    .map((contact) => ({
      name: cleanText(contact?.name, 120),
      phone: normalizeInventorPhone(contact?.phone),
      email: normalizeInventorEmail(contact?.email)
    }))
    .filter((contact) => contact.name || contact.phone || contact.email);
}

function getInventorContactsFromSettings(values) {
  const savedContacts = normalizeInventorContacts(values.inventor_contacts);
  if (savedContacts.length > 0) return savedContacts;
  const legacyContact = {
    name: "",
    phone: normalizeInventorPhone(values.inventor_contact_phone),
    email: normalizeInventorEmail(values.inventor_contact_email)
  };
  return legacyContact.phone || legacyContact.email ? [legacyContact] : [];
}

function getNameFields(payload = {}) {
  return {
    firstName: cleanText(payload.firstName ?? payload.first_name, 80),
    lastName: cleanText(payload.lastName ?? payload.last_name, 80)
  };
}

function requireFullName(payload = {}) {
  const guest = getNameFields(payload);
  if (!guest.firstName || !guest.lastName) {
    const error = new Error("Please enter first and last name.");
    error.status = 400;
    throw error;
  }
  return guest;
}

function normalizeSignInMode(value) {
  const mode = cleanText(value, 40).toLowerCase().replaceAll("-", "_");
  if (mode === "profile" || mode === "signup") return "sign_up";
  if (mode === "signin" || mode === "returning") return "sign_in";
  if (mode === "auto" || !mode) return "auto";
  return SIGN_IN_TYPES.has(mode) ? mode : "auto";
}

function findGuestByName(guest) {
  return one(
    `SELECT id, first_name, last_name
     FROM guests
     WHERE lower(first_name) = lower(?)
       AND lower(last_name) = lower(?)
     ORDER BY datetime(updated_at) DESC, id DESC
     LIMIT 1`,
    [guest.firstName, guest.lastName]
  );
}

function prepareGuestForCheckIn(payload = {}) {
  const mode = normalizeSignInMode(payload.mode ?? payload.signInType ?? payload.sign_in_type);
  const guest = requireFullName(payload);
  const existing = findGuestByName(guest);

  if (mode === "auto") {
    return existing
      ? { guest, guestId: existing.id, signInType: "sign_in", createGuest: false }
      : { guest, guestId: null, signInType: "sign_up", createGuest: true };
  }

  if (mode === "sign_in") {
    if (!existing) {
      const error = new Error(
        "This name is not signed up yet. Use the Sign In / Sign Up flow to continue."
      );
      error.status = 404;
      throw error;
    }
    return { guest, guestId: existing.id, signInType: "sign_in", createGuest: false };
  }

  if (existing) {
    return { guest, guestId: existing.id, signInType: "sign_in", createGuest: false };
  }
  return { guest, guestId: null, signInType: "sign_up", createGuest: true };
}

export function verifyNameSignIn(payload = {}) {
  const guest = requireFullName(payload);
  if (!findGuestByName(guest)) {
    const error = new Error(
      "This name is not signed up yet. Use the Sign In / Sign Up flow to continue."
    );
    error.status = 404;
    throw error;
  }
  return true;
}

export function inspectNameCheckIn(payload = {}, referenceDate = new Date()) {
  ensureCurrentDashboardDay();
  const guest = requireFullName(payload);
  const existing = findGuestByName(guest);
  if (!existing) {
    return {
      ok: true,
      alreadyCheckedInToday: false,
      signInType: "sign_up"
    };
  }
  if (findGuestCheckInForCurrentDay(existing.id, referenceDate)) {
    const error = new Error("Hey, you already signed in for today. Please tell a staff member.");
    error.status = 409;
    throw error;
  }
  return {
    ok: true,
    alreadyCheckedInToday: false,
    signInType: "sign_in"
  };
}

function createGuestProfile(guest) {
  const info = db
    .prepare("INSERT INTO guests (first_name, last_name) VALUES (?, ?)")
    .run(guest.firstName, guest.lastName);
  return Number(info.lastInsertRowid);
}

function attachGuestSummary(row) {
  if (!row) return row;
  return {
    ...row,
    guest_name: [row.first_name, row.last_name].filter(Boolean).join(" ").trim()
  };
}

function getTodayStart() {
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  return start;
}

function getLocalDayBounds(referenceDate = new Date()) {
  const start = new Date(referenceDate);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  return { start, end };
}

function findGuestCheckInForCurrentDay(guestId, referenceDate = new Date()) {
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  const bounds = getLocalDayBounds(referenceDate);
  return rows(
    `SELECT id, checked_in_at, status
     FROM check_ins
     WHERE guest_id = ?
     ORDER BY datetime(checked_in_at) DESC`,
    [guestId]
  ).find((row) => {
    const checkedInAt = parseStoredDate(row.checked_in_at);
    return (
      isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor) &&
      checkedInAt >= bounds.start &&
      checkedInAt < bounds.end
    );
  });
}

function getStoredDashboardDayStart() {
  const storedStart = getSettingValue("current_day_started_at");
  if (!storedStart) return null;
  const parsed = parseStoredDate(storedStart);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function getCurrentDashboardDayStart() {
  return getStoredDashboardDayStart() || getTodayStart();
}

function setCurrentDashboardDayStart(date = new Date(), { useCheckInFloor = true } = {}) {
  const cleanDate = new Date(date);
  cleanDate.setMilliseconds(0);
  setSettingValue("current_day_started_at", cleanDate.toISOString());
  if (useCheckInFloor) {
    const latest = one("SELECT COALESCE(MAX(id), 0) AS id FROM check_ins");
    setSettingValue("current_day_start_check_in_id", String(latest?.id || 0));
  } else {
    setSettingValue("current_day_start_check_in_id", "0");
  }
}

function getCurrentDashboardDayContext() {
  return {
    dashboardDayStart: getCurrentDashboardDayStart(),
    checkInIdFloor: Number(getSettingValue("current_day_start_check_in_id") || 0)
  };
}

function ensureCurrentDashboardDay() {
  const todayStart = getTodayStart();
  const storedStart = getStoredDashboardDayStart();
  if (storedStart && storedStart >= todayStart) return;

  const transaction = db.transaction(() => {
    db.prepare(
      `UPDATE check_ins
       SET status = 'cleared', cleared_at = CURRENT_TIMESTAMP
       WHERE status = 'active'
         AND datetime(checked_in_at) < datetime(?)`
    ).run(todayStart.toISOString());
    setCurrentDashboardDayStart(todayStart, { useCheckInFloor: false });
  });
  transaction();
}

function isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor) {
  if (checkInIdFloor > 0 && row.check_in_id !== undefined) {
    return Number(row.check_in_id) > checkInIdFloor;
  }
  if (checkInIdFloor > 0 && row.id !== undefined) {
    return Number(row.id) > checkInIdFloor;
  }
  return parseStoredDate(row.checked_in_at) >= dashboardDayStart;
}

export function getSettings() {
  const values = rows("SELECT key, value FROM settings").reduce((acc, row) => {
    acc[row.key] = row.value;
    return acc;
  }, {});
  const inventorContacts = getInventorContactsFromSettings(values);
  const customization = KIOSK_CUSTOMIZATION_KEYS.reduce((acc, key) => {
    acc[key] =
      values[key] === undefined || values[key] === ""
        ? DEFAULT_KIOSK_CUSTOMIZATION[key]
        : values[key];
    return acc;
  }, {});
  return {
    buffer_minutes: Number(values.buffer_minutes || 5),
    workday_start: values.workday_start || "08:00",
    workday_end: values.workday_end || "16:00",
    network: {
      mode: values.network_mode === "public" ? "public" : "local",
      preferred_local_url: values.preferred_local_url || "",
      public_base_url: values.public_base_url || ""
    },
    dataDeletion: getDataDeletionSettings(),
    inventorContact: inventorContacts[0] || { name: "", phone: "", email: "" },
    inventorContacts,
    customization
  };
}

export function updateSetting(key, value) {
  return updateSettings({ [key]: value });
}

export function updateSettings(settings = {}) {
  const transaction = db.transaction(() => {
    Object.entries(settings || {}).forEach(([key, value]) => {
      setSettingValue(key, normalizeSettingValue(key, value));
    });
  });
  transaction();
  return getSettings();
}

export function verifyAdminPin(pin, fallbackPin = "2468") {
  const storedHash = getSettingValue("admin_pin_hash");
  return storedHash
    ? verifySecret(String(pin || ""), storedHash)
    : String(pin || "") === String(fallbackPin || "2468");
}

export function getAdminSecuritySettings() {
  return { admin_pin_change_enabled: true };
}

export function changeAdminPin(payload = {}, fallbackPin = "2468") {
  const currentPin = payload.currentPin ?? payload.current_pin ?? "";
  const newPin = payload.newPin ?? payload.new_pin ?? "";
  if (!verifyAdminPin(currentPin, fallbackPin)) {
    const error = new Error("Current PIN did not work.");
    error.status = 401;
    throw error;
  }
  saveAdminPin(newPin);
  return true;
}

function normalizeStaffDisplayName(value) {
  return cleanText(value, 120);
}

function hasExplicitAdminSectionPermissions(payload = {}) {
  return ADMIN_SECTION_PERMISSION_KEYS.some(
    (key) => Object.hasOwn(payload, key) || Object.hasOwn(payload, `can_${key}`)
  );
}

function permissionValue(payload, current, key) {
  return payload[key] ?? payload[`can_${key}`] ?? current[key] ?? current[`can_${key}`];
}

function normalizeStaffPermissions(payload = {}, current = {}) {
  const adminSectionValues = ADMIN_SECTION_PERMISSION_KEYS.reduce((acc, key) => {
    acc[key] = Boolean(permissionValue(payload, current, key));
    return acc;
  }, {});
  const admin = Boolean(payload.admin ?? payload.can_admin ?? current.admin ?? current.can_admin);
  const shouldDefaultSectionsForLegacyAdmin =
    Boolean(current.can_admin) &&
    !hasExplicitAdminSectionPermissions(payload) &&
    !Object.hasOwn(payload, "admin") &&
    !Object.hasOwn(payload, "can_admin");

  return {
    dashboard: Boolean(
      payload.dashboard ?? payload.can_dashboard ?? current.dashboard ?? current.can_dashboard
    ),
    admin,
    about: Boolean(payload.about ?? payload.can_about ?? current.about ?? current.can_about),
    admin_excel: shouldDefaultSectionsForLegacyAdmin || adminSectionValues.admin_excel,
    admin_customization:
      shouldDefaultSectionsForLegacyAdmin || adminSectionValues.admin_customization,
    admin_activities: shouldDefaultSectionsForLegacyAdmin || adminSectionValues.admin_activities,
    admin_it: shouldDefaultSectionsForLegacyAdmin || adminSectionValues.admin_it,
    admin_users: shouldDefaultSectionsForLegacyAdmin || adminSectionValues.admin_users
  };
}

function publicStaffUser(row) {
  if (!row) return row;
  return {
    id: row.id,
    display_name: row.display_name,
    permissions: {
      dashboard: Boolean(row.can_dashboard),
      admin: Boolean(row.can_admin),
      about: Boolean(row.can_about),
      admin_excel: Boolean(row.can_admin_excel),
      admin_customization: Boolean(row.can_admin_customization),
      admin_activities: Boolean(row.can_admin_activities),
      admin_it: Boolean(row.can_admin_it),
      admin_users: Boolean(row.can_admin_users)
    },
    active: Boolean(row.active),
    created_at: row.created_at,
    updated_at: row.updated_at
  };
}

function requireStaffPin(pin) {
  const cleanPin = String(pin || "").trim();
  if (!/^\d{4,12}$/.test(cleanPin)) {
    const error = new Error("Staff PIN must be 4 to 12 numbers.");
    error.status = 400;
    throw error;
  }
  return cleanPin;
}

export function listStaffUsers() {
  return rows(
    `SELECT id, display_name, can_dashboard, can_admin, can_about,
            can_admin_excel, can_admin_customization, can_admin_activities, can_admin_it,
            can_admin_users,
            active, created_at, updated_at
     FROM staff_users
     ORDER BY active DESC, lower(display_name), id`
  ).map(publicStaffUser);
}

export function createStaffUser(payload = {}) {
  const displayName = normalizeStaffDisplayName(payload.display_name ?? payload.displayName);
  if (!displayName) {
    const error = new Error("Enter a staff user name.");
    error.status = 400;
    throw error;
  }
  const pin = requireStaffPin(payload.pin);
  ensureUniqueStaffPin(pin);
  const permissions = normalizeStaffPermissions(payload.permissions || payload);
  const info = db
    .prepare(
      `INSERT INTO staff_users
       (display_name, pin_hash, can_dashboard, can_admin, can_about,
        can_admin_excel, can_admin_customization, can_admin_activities, can_admin_it,
        can_admin_users, active)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      displayName,
      hashSecret(pin),
      permissions.dashboard ? 1 : 0,
      permissions.admin ? 1 : 0,
      permissions.about ? 1 : 0,
      permissions.admin_excel ? 1 : 0,
      permissions.admin_customization ? 1 : 0,
      permissions.admin_activities ? 1 : 0,
      permissions.admin_it ? 1 : 0,
      permissions.admin_users ? 1 : 0,
      payload.active === false ? 0 : 1
    );
  return listStaffUsers().find((user) => Number(user.id) === Number(info.lastInsertRowid));
}

export function updateStaffUser(id, payload = {}) {
  const current = one("SELECT * FROM staff_users WHERE id = ?", [id]);
  if (!current) {
    const error = new Error("Staff user not found.");
    error.status = 404;
    throw error;
  }
  const displayName = normalizeStaffDisplayName(
    payload.display_name ?? payload.displayName ?? current.display_name
  );
  if (!displayName) {
    const error = new Error("Enter a staff user name.");
    error.status = 400;
    throw error;
  }
  const permissions = normalizeStaffPermissions(payload.permissions || payload, {
    dashboard: current.can_dashboard,
    admin: current.can_admin,
    about: current.can_about,
    admin_excel: current.can_admin_excel,
    admin_customization: current.can_admin_customization,
    admin_activities: current.can_admin_activities,
    admin_it: current.can_admin_it,
    admin_users: current.can_admin_users
  });
  const pin = payload.pin ? requireStaffPin(payload.pin) : "";
  if (pin) ensureUniqueStaffPin(pin, Number(id));
  const pinHash = pin ? hashSecret(pin) : current.pin_hash;
  db.prepare(
    `UPDATE staff_users
     SET display_name = ?, pin_hash = ?, can_dashboard = ?, can_admin = ?, can_about = ?,
         can_admin_excel = ?, can_admin_customization = ?, can_admin_activities = ?,
         can_admin_it = ?,
         can_admin_users = ?,
         active = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(
    displayName,
    pinHash,
    permissions.dashboard ? 1 : 0,
    permissions.admin ? 1 : 0,
    permissions.about ? 1 : 0,
    permissions.admin_excel ? 1 : 0,
    permissions.admin_customization ? 1 : 0,
    permissions.admin_activities ? 1 : 0,
    permissions.admin_it ? 1 : 0,
    permissions.admin_users ? 1 : 0,
    payload.active === undefined ? current.active : payload.active ? 1 : 0,
    id
  );
  return listStaffUsers().find((user) => Number(user.id) === Number(id));
}

export function deleteStaffUser(id) {
  const current = one("SELECT * FROM staff_users WHERE id = ?", [id]);
  if (!current) {
    const error = new Error("Staff user not found.");
    error.status = 404;
    throw error;
  }
  db.prepare("DELETE FROM staff_users WHERE id = ?").run(id);
  return publicStaffUser(current);
}

export function verifyStaffUserPin(pin) {
  const cleanPin = String(pin || "").trim();
  if (!cleanPin) return null;
  const users = rows(
    `SELECT *
     FROM staff_users
     WHERE active = 1
     ORDER BY lower(display_name), id`
  );
  const user = users.find((candidate) => verifySecret(cleanPin, candidate.pin_hash));
  return user ? publicStaffUser(user) : null;
}

export function recordStaffAuditLog(payload = {}) {
  const actorType = ["owner", "staff", "system"].includes(payload.actorType)
    ? payload.actorType
    : "staff";
  const actorName = cleanAuditText(payload.actorName || "Unknown staff", 120);
  const action = cleanAuditText(payload.action || "action", 80);
  const area = cleanAuditText(payload.area || "general", 80);
  const summary = cleanAuditText(payload.summary || "Software action recorded.", 500);
  const info = db
    .prepare(
      `INSERT INTO staff_audit_logs
       (actor_type, actor_id, actor_name, action, area, subject_type, subject_id,
        summary, details_json, ip_address, user_agent)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      actorType,
      cleanAuditText(payload.actorId, 80) || null,
      actorName,
      action,
      area,
      cleanAuditText(payload.subjectType, 80) || null,
      cleanAuditText(payload.subjectId, 120) || null,
      summary,
      stringifyAuditDetails(payload.details),
      cleanAuditText(payload.ipAddress, 120) || null,
      cleanAuditText(payload.userAgent, 300) || null
    );
  return listStaffAuditLogs({ id: info.lastInsertRowid, limit: 1 })[0];
}

export function listStaffAuditLogs(filters = {}) {
  const clauses = [];
  const params = [];
  if (filters.id) {
    clauses.push("id = ?");
    params.push(Number(filters.id));
  }
  const area = cleanAuditText(filters.area, 80);
  if (area && area !== "all") {
    clauses.push("area = ?");
    params.push(area);
  }
  const actor = cleanAuditText(filters.actor, 120);
  if (actor) {
    clauses.push("lower(actor_name) LIKE ?");
    params.push(`%${actor.toLowerCase()}%`);
  }
  const action = cleanAuditText(filters.action, 80);
  if (action) {
    clauses.push("action = ?");
    params.push(action);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const limit = Math.min(500, Math.max(10, Number(filters.limit) || 100));
  return rows(
    `SELECT id, actor_type, actor_id, actor_name, action, area, subject_type, subject_id,
            summary, details_json, ip_address, user_agent, created_at
     FROM staff_audit_logs
     ${where}
     ORDER BY datetime(created_at) DESC, id DESC
     LIMIT ?`,
    [...params, limit]
  ).map(publicStaffAuditLog);
}

function ensureUniqueStaffPin(pin, ignoredUserId = null) {
  const users = rows("SELECT id, pin_hash FROM staff_users");
  const duplicate = users.find(
    (user) => Number(user.id) !== Number(ignoredUserId) && verifySecret(pin, user.pin_hash)
  );
  if (duplicate) {
    const error = new Error("That staff PIN is already used by another staff user.");
    error.status = 409;
    throw error;
  }
}

function publicStaffAuditLog(row) {
  if (!row) return row;
  return {
    id: row.id,
    actor_type: row.actor_type,
    actor_id: row.actor_id,
    actor_name: row.actor_name,
    action: row.action,
    area: row.area,
    subject_type: row.subject_type,
    subject_id: row.subject_id,
    summary: row.summary,
    details: parseAuditDetails(row.details_json),
    ip_address: row.ip_address,
    user_agent: row.user_agent,
    created_at: row.created_at
  };
}

function cleanAuditText(value, maxLength = 255) {
  return String(value || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function stringifyAuditDetails(details) {
  try {
    const json = JSON.stringify(details || {});
    if (json.length <= 4000) return json;
    return JSON.stringify({
      note: "Details were shortened.",
      preview: json.slice(0, 3800)
    });
  } catch {
    return "{}";
  }
}

function parseAuditDetails(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function normalizeActivityPayload(payload, current = {}) {
  const name = cleanText(payload.name ?? current.name, 120);
  const generatedTranslations = buildActivityTranslations(name);
  const nameChanged = normalizeActivityName(name) !== normalizeActivityName(current.name);
  const timeLimitEnabled =
    payload.time_limit_enabled === undefined
      ? Boolean(current.time_limit_enabled ?? true)
      : Boolean(payload.time_limit_enabled);
  const dailyLimitEnabled =
    payload.daily_limit_enabled === undefined
      ? Boolean(current.daily_limit_enabled)
      : Boolean(payload.daily_limit_enabled);
  const alarmEnabled =
    timeLimitEnabled &&
    (payload.alarm_enabled === undefined
      ? Boolean(current.alarm_enabled)
      : Boolean(payload.alarm_enabled));
  const availabilityWindowEnabled =
    payload.availability_window_enabled === undefined
      ? Boolean(current.availability_window_enabled)
      : Boolean(payload.availability_window_enabled);
  const monthlyWindowEnabled =
    payload.monthly_window_enabled === undefined
      ? Boolean(current.monthly_window_enabled)
      : Boolean(payload.monthly_window_enabled);
  const yearlyWindowEnabled =
    payload.yearly_window_enabled === undefined
      ? Boolean(current.yearly_window_enabled)
      : Boolean(payload.yearly_window_enabled);
  const weeklyWindowEnabled =
    payload.weekly_window_enabled === undefined
      ? Boolean(current.weekly_window_enabled)
      : Boolean(payload.weekly_window_enabled);
  const durationMinutes = Math.max(
    1,
    Number(payload.duration_minutes ?? current.duration_minutes ?? 20)
  );
  const dailyLimit = dailyLimitEnabled
    ? Math.max(1, Number(payload.daily_limit ?? current.daily_limit ?? 1))
    : null;
  const waitlistEnabled =
    payload.waitlist_enabled === undefined
      ? Boolean(current.waitlist_enabled)
      : Boolean(payload.waitlist_enabled);
  const confirmedSpots = waitlistEnabled
    ? Math.max(0, Number(payload.confirmed_spots ?? current.confirmed_spots ?? dailyLimit ?? 1))
    : null;
  const waitlistSpots = waitlistEnabled
    ? Math.max(0, Number(payload.waitlist_spots ?? current.waitlist_spots ?? 0))
    : null;
  const adjustedDailyLimit =
    waitlistEnabled && dailyLimitEnabled ? Math.max(1, confirmedSpots + waitlistSpots) : dailyLimit;
  const alarmMinutesBefore = Math.max(
    1,
    Math.min(
      durationMinutes,
      Number(payload.alarm_minutes_before ?? current.alarm_minutes_before ?? 5)
    )
  );
  const availabilityStart = normalizeClockTime(
    payload.availability_start ?? current.availability_start,
    "08:00"
  );
  const availabilityEnd = normalizeClockTime(
    payload.availability_end ?? current.availability_end,
    "16:00"
  );
  if (availabilityWindowEnabled && availabilityStart === availabilityEnd) {
    const error = new Error("Activity start and end times must be different.");
    error.status = 400;
    throw error;
  }
  const monthlyStartDay = normalizeDayOfMonth(
    payload.monthly_start_day ?? current.monthly_start_day,
    1
  );
  const monthlyEndDay = normalizeDayOfMonth(payload.monthly_end_day ?? current.monthly_end_day, 31);
  const yearlyStart = normalizeMonthDay(payload.yearly_start ?? current.yearly_start, "01-01");
  const yearlyEnd = normalizeMonthDay(payload.yearly_end ?? current.yearly_end, "12-31");

  const rawCapacity = payload.capacity === undefined ? current.capacity : payload.capacity;
  const capacity =
    rawCapacity == null || rawCapacity === "" ? (timeLimitEnabled ? 1 : null) : Number(rawCapacity);
  if (capacity !== null && (!Number.isInteger(capacity) || capacity < 1 || capacity > 100)) {
    throw Object.assign(new Error("People at once must be a whole number from 1 to 100."), {
      status: 400
    });
  }
  return {
    name,
    name_es: normalizeActivityTranslation(
      "name_es",
      payload,
      current,
      generatedTranslations,
      nameChanged
    ),
    name_hmn: normalizeActivityTranslation(
      "name_hmn",
      payload,
      current,
      generatedTranslations,
      nameChanged
    ),
    name_so: normalizeActivityTranslation(
      "name_so",
      payload,
      current,
      generatedTranslations,
      nameChanged
    ),
    durationMinutes,
    capacity,
    timeLimitEnabled,
    availabilityWindowEnabled,
    availabilityStart,
    availabilityEnd,
    weeklyWindowEnabled,
    weeklyDays: normalizeWeeklyDays(payload.weekly_days ?? current.weekly_days),
    monthlyWindowEnabled,
    monthlyStartDay,
    monthlyEndDay,
    yearlyWindowEnabled,
    yearlyStart,
    yearlyEnd,
    dailyLimitEnabled,
    dailyLimit: adjustedDailyLimit,
    waitlistEnabled,
    confirmedSpots,
    waitlistSpots,
    alarmEnabled,
    alarmMinutesBefore,
    icon: cleanText(payload.icon ?? current.icon ?? "heart-hand", 60),
    active: payload.active === undefined ? Boolean(current.active ?? true) : Boolean(payload.active)
  };
}

function normalizeActivityTranslation(field, payload, current, generatedTranslations, nameChanged) {
  const payloadHasField = Object.hasOwn(payload, field);
  const incoming = payloadHasField ? cleanText(payload[field], 140) : "";
  const currentValue = cleanText(current[field], 140);
  if (incoming && (!nameChanged || incoming !== currentValue)) return incoming;
  if (!nameChanged && currentValue) return currentValue;
  return generatedTranslations[field] || "";
}

function normalizeClockTime(value, fallback) {
  const match = String(value || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return fallback;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return fallback;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`;
}

function normalizeWeeklyDays(value) {
  const parts = Array.isArray(value) ? value : String(value || "").split(",");
  const days = [
    ...new Set(parts.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))
  ];
  return days.length ? days.toSorted((a, b) => a - b).join(",") : "0,1,2,3,4,5,6";
}

function normalizeDayOfMonth(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(31, Math.max(1, parsed)) : fallback;
}

function normalizeMonthDay(value, fallback) {
  const match = String(value || "").match(/^(\d{1,2})-(\d{1,2})$/);
  if (!match) return fallback;
  const month = Math.min(12, Math.max(1, Number(match[1])));
  const maxDay = new Date(2000, month, 0).getDate();
  const day = Math.min(maxDay, Math.max(1, Number(match[2])));
  return `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function valueFallsInRecurringRange(value, start, end) {
  return start <= end ? value >= start && value <= end : value >= start || value <= end;
}

function isActivityDateAvailable(activity, referenceDate = new Date()) {
  if (activity.weekly_window_enabled) {
    const weeklyDays = new Set(
      String(activity.weekly_days || "0,1,2,3,4,5,6")
        .split(",")
        .map(Number)
        .filter((day) => Number.isInteger(day))
    );
    if (!weeklyDays.has(referenceDate.getDay())) return false;
  }
  if (
    activity.monthly_window_enabled &&
    !valueFallsInRecurringRange(
      referenceDate.getDate(),
      Number(activity.monthly_start_day || 1),
      Number(activity.monthly_end_day || 31)
    )
  ) {
    return false;
  }
  if (activity.yearly_window_enabled) {
    const monthDay = `${String(referenceDate.getMonth() + 1).padStart(2, "0")}-${String(
      referenceDate.getDate()
    ).padStart(2, "0")}`;
    if (
      !valueFallsInRecurringRange(
        monthDay,
        activity.yearly_start || "01-01",
        activity.yearly_end || "12-31"
      )
    ) {
      return false;
    }
  }
  return true;
}

function activityUsageCounts() {
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  const counts = new Map();
  rows(
    `SELECT sai.activity_id, sai.check_in_id, ci.checked_in_at
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id`
  )
    .filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor))
    .forEach((row) => {
      const key = Number(row.activity_id);
      counts.set(key, (counts.get(key) || 0) + 1);
    });
  return counts;
}

export function getActivities({ includeInactive = false, checkSlots = false } = {}) {
  ensureCurrentDashboardDay();
  const usage = activityUsageCounts();
  const bookings = checkSlots ? getActiveScheduledItems() : [];
  const settings = getSettings();
  const now = new Date();
  const where = includeInactive ? "" : "WHERE active = 1";
  return rows(
    `SELECT id, capacity, name, name_es, name_hmn, name_so,
            duration_minutes, time_limit_enabled, availability_window_enabled,
            availability_start, availability_end,
            weekly_window_enabled, weekly_days,
            monthly_window_enabled, monthly_start_day, monthly_end_day,
            yearly_window_enabled, yearly_start, yearly_end,
            daily_limit_enabled,
            daily_limit, waitlist_enabled, confirmed_spots, waitlist_spots,
            alarm_enabled, alarm_minutes_before, icon, active, sort_order
     FROM activities
     ${where}
     ORDER BY sort_order, name`
  ).map((activity) => {
    const dailyUsed = usage.get(Number(activity.id)) || 0;
    const dailyLimitEnabled = Boolean(activity.daily_limit_enabled);
    const remaining = dailyLimitEnabled
      ? Math.max(0, Number(activity.daily_limit || 0) - dailyUsed)
      : null;
    const availabilityWindowEnabled = Boolean(activity.availability_window_enabled);
    const weeklyWindowEnabled = Boolean(activity.weekly_window_enabled);
    const monthlyWindowEnabled = Boolean(activity.monthly_window_enabled);
    const yearlyWindowEnabled = Boolean(activity.yearly_window_enabled);
    const availabilityBounds = getActivityBounds(now, activity, settings);
    const isAvailableNow =
      isActivityDateAvailable(activity, now) &&
      (!availabilityWindowEnabled ||
        (now >= availabilityBounds.start && now < availabilityBounds.end));
    let noSlot = false;
    if (checkSlots && isAvailableNow && activity.time_limit_enabled) {
      try {
        scheduleActivities({
          activities: [activity],
          guestId: -1,
          existingItems: bookings,
          bufferMinutes: settings.buffer_minutes,
          settings,
          now
        });
      } catch (error) {
        if (error.status !== 409) throw error;
        noSlot = true;
      }
    }
    const hasWindow = availabilityBounds.start < availabilityBounds.end;
    return {
      ...activity,
      active: Boolean(activity.active),
      time_limit_enabled: Boolean(activity.time_limit_enabled),
      availability_window_enabled: availabilityWindowEnabled,
      weekly_window_enabled: weeklyWindowEnabled,
      weekly_days: normalizeWeeklyDays(activity.weekly_days),
      monthly_window_enabled: monthlyWindowEnabled,
      yearly_window_enabled: yearlyWindowEnabled,
      daily_limit_enabled: dailyLimitEnabled,
      waitlist_enabled: Boolean(activity.waitlist_enabled),
      confirmed_spots: activity.confirmed_spots === null ? null : Number(activity.confirmed_spots),
      waitlist_spots: activity.waitlist_spots === null ? null : Number(activity.waitlist_spots),
      alarm_enabled: Boolean(activity.alarm_enabled),
      daily_used: dailyUsed,
      daily_remaining: remaining,
      is_full: dailyLimitEnabled && remaining <= 0,
      effective_start: hasWindow ? availabilityBounds.start.toTimeString().slice(0, 5) : null,
      effective_end: hasWindow ? availabilityBounds.end.toTimeString().slice(0, 5) : null,
      is_available_now: isAvailableNow && !noSlot,
      is_unavailable: !isAvailableNow || noSlot
    };
  });
}

export function createActivity(payload) {
  const activity = normalizeActivityPayload(payload);
  if (!activity.name) {
    const error = new Error("Enter an activity name.");
    error.status = 400;
    throw error;
  }
  const maxSort = one(
    "SELECT COALESCE(MAX(sort_order), 0) AS sort_order FROM activities"
  ).sort_order;
  const info = db
    .prepare(
      `INSERT INTO activities
       (capacity, name, name_es, name_hmn, name_so,
        duration_minutes, time_limit_enabled, availability_window_enabled,
        availability_start, availability_end,
        weekly_window_enabled, weekly_days,
        monthly_window_enabled, monthly_start_day, monthly_end_day,
        yearly_window_enabled, yearly_start, yearly_end,
        daily_limit_enabled, daily_limit, waitlist_enabled, confirmed_spots, waitlist_spots,
        alarm_enabled, alarm_minutes_before, icon, active, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      activity.capacity,
      activity.name,
      activity.name_es,
      activity.name_hmn,
      activity.name_so,
      activity.durationMinutes,
      activity.timeLimitEnabled ? 1 : 0,
      activity.availabilityWindowEnabled ? 1 : 0,
      activity.availabilityStart,
      activity.availabilityEnd,
      activity.weeklyWindowEnabled ? 1 : 0,
      activity.weeklyDays,
      activity.monthlyWindowEnabled ? 1 : 0,
      activity.monthlyStartDay,
      activity.monthlyEndDay,
      activity.yearlyWindowEnabled ? 1 : 0,
      activity.yearlyStart,
      activity.yearlyEnd,
      activity.dailyLimitEnabled ? 1 : 0,
      activity.dailyLimit,
      activity.waitlistEnabled ? 1 : 0,
      activity.confirmedSpots,
      activity.waitlistSpots,
      activity.alarmEnabled ? 1 : 0,
      activity.alarmMinutesBefore,
      activity.icon,
      activity.active ? 1 : 0,
      maxSort + 1
    );
  return getActivities({ includeInactive: true }).find(
    (candidate) => Number(candidate.id) === Number(info.lastInsertRowid)
  );
}

function syncActiveWaitingItemsWithActivity(activity) {
  ensureCurrentDashboardDay();
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  const candidates = rows(
    `SELECT sai.id, sai.check_in_id, ci.checked_in_at
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     WHERE sai.activity_id = ?
       AND sai.status = 'Waiting'
       AND ci.status = 'active'`,
    [activity.id]
  ).filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor));
  if (candidates.length === 0) return 0;

  const translations = buildScheduledActivityTranslations(activity);
  const shouldSchedule = Boolean(activity.active) && Boolean(activity.time_limit_enabled);
  const update = db.prepare(
    `UPDATE scheduled_activity_items
     SET activity_name = ?,
         activity_name_es = ?,
         activity_name_hmn = ?,
         activity_name_so = ?,
         duration_minutes = ?,
         is_timed = ?,
         activity_window_enabled = ?,
         activity_start_time = ?,
         activity_end_time = ?,
         scheduled_start = CASE WHEN ? = 1 THEN scheduled_start ELSE NULL END,
         scheduled_end = CASE WHEN ? = 1 THEN scheduled_end ELSE NULL END,
         alarm_enabled = ?,
         alarm_minutes_before = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  );
  const transaction = db.transaction(() => {
    candidates.forEach((row) => {
      update.run(
        activity.name,
        translations.activity_name_es,
        translations.activity_name_hmn,
        translations.activity_name_so,
        activity.duration_minutes,
        shouldSchedule ? 1 : 0,
        activity.availability_window_enabled ? 1 : 0,
        activity.availability_start,
        activity.availability_end,
        shouldSchedule ? 1 : 0,
        shouldSchedule ? 1 : 0,
        shouldSchedule && activity.alarm_enabled ? 1 : 0,
        activity.alarm_minutes_before || 5,
        row.id
      );
    });
  });
  transaction();
  return candidates.length;
}

function runningForActivity(id) {
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  return rows(
    `SELECT sai.room_number, sai.check_in_id, ci.checked_in_at FROM scheduled_activity_items sai
    JOIN check_ins ci ON ci.id=sai.check_in_id
    WHERE sai.activity_id=? AND sai.status='In Progress' AND ci.status='active'`,
    [id]
  ).filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor));
}

export function updateActivity(id, payload) {
  ensureCurrentDashboardDay();
  return db.transaction(() => saveActivity(id, payload))();
}

function saveActivity(id, payload) {
  const current = one("SELECT * FROM activities WHERE id = ?", [id]);
  if (!current) {
    const error = new Error("Activity not found.");
    error.status = 404;
    throw error;
  }
  const activity = normalizeActivityPayload(payload, current);
  if (!activity.name) {
    const error = new Error("Enter an activity name.");
    error.status = 400;
    throw error;
  }
  const capacityChanged = activity.capacity !== current.capacity;
  if (capacityChanged && activity.capacity) {
    const running = runningForActivity(id);
    if (
      running.length > activity.capacity ||
      running.some((row) => row.room_number > activity.capacity)
    )
      throw Object.assign(
        new Error("Finish the active spots above this limit before reducing capacity."),
        { status: 409 }
      );
  }
  db.prepare(
    `UPDATE activities
     SET capacity = ?, name = ?, name_es = ?, name_hmn = ?, name_so = ?,
         duration_minutes = ?, time_limit_enabled = ?,
         availability_window_enabled = ?, availability_start = ?, availability_end = ?,
         weekly_window_enabled = ?, weekly_days = ?,
         monthly_window_enabled = ?, monthly_start_day = ?, monthly_end_day = ?,
         yearly_window_enabled = ?, yearly_start = ?, yearly_end = ?,
         daily_limit_enabled = ?, daily_limit = ?, waitlist_enabled = ?,
         confirmed_spots = ?, waitlist_spots = ?, alarm_enabled = ?,
         alarm_minutes_before = ?, icon = ?, active = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(
    activity.capacity,
    activity.name,
    activity.name_es,
    activity.name_hmn,
    activity.name_so,
    activity.durationMinutes,
    activity.timeLimitEnabled ? 1 : 0,
    activity.availabilityWindowEnabled ? 1 : 0,
    activity.availabilityStart,
    activity.availabilityEnd,
    activity.weeklyWindowEnabled ? 1 : 0,
    activity.weeklyDays,
    activity.monthlyWindowEnabled ? 1 : 0,
    activity.monthlyStartDay,
    activity.monthlyEndDay,
    activity.yearlyWindowEnabled ? 1 : 0,
    activity.yearlyStart,
    activity.yearlyEnd,
    activity.dailyLimitEnabled ? 1 : 0,
    activity.dailyLimit,
    activity.waitlistEnabled ? 1 : 0,
    activity.confirmedSpots,
    activity.waitlistSpots,
    activity.alarmEnabled ? 1 : 0,
    activity.alarmMinutesBefore,
    activity.icon,
    activity.active ? 1 : 0,
    id
  );
  const updated = getActivities({ includeInactive: true }).find(
    (candidate) => Number(candidate.id) === Number(id)
  );
  const syncedItems = syncActiveWaitingItemsWithActivity(updated);
  if (syncedItems > 0) {
    try {
      rebalanceActiveWaitingSchedule();
    } catch (error) {
      if (capacityChanged) throw error;
      return {
        ...updated,
        active_schedule_warning:
          error.message ||
          "Activity was saved, but today's waiting schedule could not be fully rebuilt."
      };
    }
  }
  return updated;
}

export function deleteActivity(id) {
  const current = one("SELECT * FROM activities WHERE id = ?", [id]);
  if (!current) {
    const error = new Error("Activity not found.");
    error.status = 404;
    throw error;
  }
  const transaction = db.transaction(() => {
    db.prepare(
      `UPDATE scheduled_activity_items
       SET activity_id = NULL, updated_at = CURRENT_TIMESTAMP
       WHERE activity_id = ?`
    ).run(id);
    db.prepare("DELETE FROM activities WHERE id = ?").run(id);
  });
  transaction();
  return current;
}

export function applyDefaultActivities() {
  applyListeningHouseActivityPreset(db, { replaceStockDefaults: false });
  return getDashboardData();
}

export function getActiveScheduledItems() {
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  return rows(
    `SELECT sai.*, (SELECT capacity FROM activities WHERE id=sai.activity_id) AS capacity, ci.language, ci.checked_in_at
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     WHERE ci.status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})
       AND sai.status IN (${DASHBOARD_ITEM_STATUSES.map(() => "?").join(",")})
       AND sai.is_timed = 1
     ORDER BY datetime(sai.scheduled_start), sai.sort_order`,
    [...ACTIVE_STATUSES, ...DASHBOARD_ITEM_STATUSES]
  ).filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor));
}

function getScheduledItemsForActiveCheckIns() {
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  return rows(
    `SELECT sai.*, (SELECT capacity FROM activities WHERE id=sai.activity_id) AS capacity, ci.language, ci.checked_in_at
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     WHERE ci.status IN (${ACTIVE_STATUSES.map(() => "?").join(",")})
       AND sai.is_timed = 1
     ORDER BY datetime(sai.scheduled_start), sai.sort_order`,
    ACTIVE_STATUSES
  ).filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor));
}

export function rebalanceActiveWaitingSchedule(now = new Date()) {
  ensureCurrentDashboardDay();
  const settings = getSettings();
  const repairedItems = rebalanceWaitingSchedule({
    items: getScheduledItemsForActiveCheckIns(),
    bufferMinutes: settings.buffer_minutes,
    settings,
    now
  });
  const transaction = db.transaction(() => {
    const update = db.prepare(
      `UPDATE scheduled_activity_items
       SET scheduled_start = ?, scheduled_end = ?, room_number = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND status = 'Waiting'`
    );
    repairedItems.forEach((item) => {
      if (item.status === "Waiting") {
        update.run(item.scheduled_start, item.scheduled_end, item.room_number, item.id);
      }
    });
  });
  transaction();
  return repairedItems;
}

function validateDailyLimits(activities) {
  const usage = activityUsageCounts();
  activities.forEach((activity) => {
    if (!activity.daily_limit_enabled) return;
    const used = usage.get(Number(activity.id)) || 0;
    if (used >= Number(activity.daily_limit)) {
      const error = new Error(`${activity.name} has reached its daily limit.`);
      error.status = 409;
      throw error;
    }
  });
}

function validateActivityAvailability(activities, settings, now = new Date()) {
  if (!isWithinWorkday(now, settings)) {
    const error = new Error("The workday is closed. Please ask staff for help.");
    error.status = 409;
    throw error;
  }

  activities.forEach((activity) => {
    const unavailableByDate = !isActivityDateAvailable(activity, now);
    const bounds = getActivityBounds(now, activity, settings);
    const unavailableByTime =
      activity.availability_window_enabled && (now < bounds.start || now >= bounds.end);
    if (unavailableByDate || unavailableByTime) {
      const error = new Error(`${activity.name} is not available right now.`);
      error.status = 409;
      throw error;
    }
  });
}

function resolveServiceSpot(activity, usedToday) {
  const used = Math.max(0, Number(usedToday || 0));
  if (!activity.waitlist_enabled) {
    return { status: "confirmed", number: used + 1 };
  }
  const confirmedSpots = Math.max(0, Number(activity.confirmed_spots || 0));
  if (used < confirmedSpots) {
    return { status: "confirmed", number: used + 1 };
  }
  return { status: "waitlist", number: used - confirmedSpots + 1 };
}

export function createCheckIn({ activityIds, language, signIn }) {
  ensureCurrentDashboardDay();
  if (!Array.isArray(activityIds) || activityIds.length === 0) {
    const error = new Error("Please choose at least one activity.");
    error.status = 400;
    throw error;
  }

  const guestContext = prepareGuestForCheckIn(signIn || {});
  const placeholders = activityIds.map(() => "?").join(",");
  const activities = rows(
    `SELECT id, capacity, name, name_es, name_hmn, name_so,
            duration_minutes, time_limit_enabled, availability_window_enabled,
            availability_start, availability_end,
            weekly_window_enabled, weekly_days,
            monthly_window_enabled, monthly_start_day, monthly_end_day,
            yearly_window_enabled, yearly_start, yearly_end,
            daily_limit_enabled,
            daily_limit, waitlist_enabled, confirmed_spots, waitlist_spots,
            alarm_enabled, alarm_minutes_before
     FROM activities
     WHERE active = 1 AND id IN (${placeholders})
     ORDER BY sort_order, name`,
    activityIds.map(Number)
  ).map((activity) => ({
    ...activity,
    time_limit_enabled: Boolean(activity.time_limit_enabled),
    availability_window_enabled: Boolean(activity.availability_window_enabled),
    weekly_window_enabled: Boolean(activity.weekly_window_enabled),
    weekly_days: normalizeWeeklyDays(activity.weekly_days),
    monthly_window_enabled: Boolean(activity.monthly_window_enabled),
    yearly_window_enabled: Boolean(activity.yearly_window_enabled),
    daily_limit_enabled: Boolean(activity.daily_limit_enabled),
    waitlist_enabled: Boolean(activity.waitlist_enabled),
    confirmed_spots: activity.confirmed_spots === null ? null : Number(activity.confirmed_spots),
    waitlist_spots: activity.waitlist_spots === null ? null : Number(activity.waitlist_spots),
    alarm_enabled: Boolean(activity.alarm_enabled)
  }));
  if (activities.length !== new Set(activityIds.map(Number)).size) {
    const error = new Error("One or more selected activities are not available right now.");
    error.status = 400;
    throw error;
  }
  validateDailyLimits(activities);

  const settings = getSettings();
  validateActivityAvailability(activities, settings);
  const existingItems = getActiveScheduledItems();
  const transaction = db.transaction(() => {
    const guestId = guestContext.createGuest
      ? createGuestProfile(guestContext.guest)
      : guestContext.guestId;
    if (!guestContext.createGuest) {
      db.prepare("UPDATE guests SET updated_at = CURRENT_TIMESTAMP WHERE id = ?").run(guestId);
    }
    if (findGuestCheckInForCurrentDay(guestId)) {
      const error = new Error("Hey, you already signed in for today. Please tell a staff member.");
      error.status = 409;
      throw error;
    }

    validateDailyLimits(activities);
    validateActivityAvailability(activities, settings);
    const usageBefore = activityUsageCounts();
    const checkedAt = new Date();
    const checkInInfo = db
      .prepare(
        `INSERT INTO check_ins (guest_id, sign_in_type, language, status, checked_in_at)
         VALUES (?, ?, ?, 'active', ?)`
      )
      .run(
        guestId,
        guestContext.signInType,
        language || "en",
        checkedAt.toISOString().slice(0, 19).replace("T", " ")
      );
    const checkInId = Number(checkInInfo.lastInsertRowid);
    const timedItems = scheduleActivities({
      now: checkedAt,
      activities,
      guestId,
      existingItems,
      bufferMinutes: settings.buffer_minutes,
      settings
    });
    const timedByActivity = new Map(timedItems.map((item) => [Number(item.activity_id), item]));
    const insertItem = db.prepare(
      `INSERT INTO scheduled_activity_items
       (check_in_id, activity_id, guest_id, activity_name,
        activity_name_es, activity_name_hmn, activity_name_so,
        duration_minutes, is_timed,
        activity_window_enabled, activity_start_time, activity_end_time,
        scheduled_start, scheduled_end,
        alarm_enabled, alarm_minutes_before, service_spot_status, service_spot_number,
        status, room_number, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Waiting', ?, ?)`
    );
    activities.forEach((activity, index) => {
      const timed = timedByActivity.get(Number(activity.id));
      const translations = buildScheduledActivityTranslations(activity);
      const spot = resolveServiceSpot(activity, usageBefore.get(Number(activity.id)) || 0);
      insertItem.run(
        checkInId,
        activity.id,
        guestId,
        activity.name,
        translations.activity_name_es,
        translations.activity_name_hmn,
        translations.activity_name_so,
        activity.duration_minutes,
        timed ? 1 : 0,
        activity.availability_window_enabled ? 1 : 0,
        activity.availability_start,
        activity.availability_end,
        timed?.scheduled_start || null,
        timed?.scheduled_end || null,
        timed?.alarm_enabled || 0,
        timed?.alarm_minutes_before || activity.alarm_minutes_before || 5,
        spot.status,
        spot.number,
        timed?.room_number || 1,
        index + 1
      );
      usageBefore.set(Number(activity.id), (usageBefore.get(Number(activity.id)) || 0) + 1);
    });
    // The initial booking already fits. Preserve it if older waiting items
    // can no longer be repacked before closing.
    try {
      rebalanceActiveWaitingSchedule(checkedAt);
    } catch (error) {
      if (error.status !== 409) throw error;
    }
    return checkInId;
  });

  const checkInId = transaction();
  return getCheckIn(checkInId);
}

export function getCheckIn(id) {
  const checkIn = one(
    `SELECT ci.*, g.first_name, g.last_name
     FROM check_ins ci
     JOIN guests g ON g.id = ci.guest_id
     WHERE ci.id = ?`,
    [id]
  );
  if (!checkIn) return null;
  const items = rows(
    `SELECT * FROM scheduled_activity_items
     WHERE check_in_id = ?
     ORDER BY sort_order, datetime(scheduled_start)`,
    [id]
  ).map(normalizeScheduledItem);
  return { ...attachGuestSummary(checkIn), items };
}

function normalizeScheduledItem(item) {
  return {
    ...item,
    is_timed: Boolean(item.is_timed),
    activity_window_enabled: Boolean(item.activity_window_enabled),
    alarm_enabled: Boolean(item.alarm_enabled)
  };
}

export function getDashboardData() {
  ensureCurrentDashboardDay();
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  const dailyNumberRows =
    checkInIdFloor > 0
      ? rows(
          `SELECT id, checked_in_at
           FROM check_ins
           WHERE id > ?
           ORDER BY datetime(checked_in_at), id`,
          [checkInIdFloor]
        )
      : rows(
          `SELECT id, checked_in_at
           FROM check_ins
           WHERE checked_in_at >= ?
           ORDER BY datetime(checked_in_at), id`,
          [formatSqliteUtcTimestamp(dashboardDayStart)]
        );
  const dailyNumbers = new Map(dailyNumberRows.map((row, index) => [Number(row.id), index + 1]));
  const activeCheckIns = rows(
    `SELECT ci.*, g.first_name, g.last_name
     FROM check_ins ci
     JOIN guests g ON g.id = ci.guest_id
     WHERE ci.status = 'active'
     ORDER BY datetime(ci.checked_in_at) DESC`
  )
    .filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor))
    .map((checkIn) => ({
      ...attachGuestSummary(checkIn),
      daily_number: dailyNumbers.get(Number(checkIn.id)),
      items: rows(
        `SELECT * FROM scheduled_activity_items
         WHERE check_in_id = ?
         ORDER BY sort_order, datetime(scheduled_start)`,
        [checkIn.id]
      ).map(normalizeScheduledItem)
    }));

  const scheduledItems = rows(
    `SELECT
       sai.*, (SELECT capacity FROM activities WHERE id=sai.activity_id) AS capacity, ci.language, ci.checked_in_at, ci.sign_in_type,
       g.first_name, g.last_name
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     JOIN guests g ON g.id = ci.guest_id
     WHERE ci.status = 'active'
     ORDER BY sai.is_timed DESC, datetime(sai.scheduled_start), sai.sort_order`
  )
    .filter((row) => isInCurrentDashboardDay(row, dashboardDayStart, checkInIdFloor))
    .map((row) => ({
      ...normalizeScheduledItem(attachGuestSummary(row)),
      daily_number: dailyNumbers.get(Number(row.check_in_id))
    }));

  return {
    activeCheckIns,
    scheduledItems,
    activities: getActivities({ includeInactive: true }),
    settings: getSettings(),
    totals: getDailyTotals()
  };
}

function tvGuestDisplayName(item) {
  const firstName = cleanText(item.first_name, 40);
  const lastInitial = cleanText(item.last_name, 40).charAt(0).toUpperCase();
  if (!firstName) return "Guest";
  return lastInitial ? `${firstName} ${lastInitial}.` : firstName;
}

function minutesUntil(start, now) {
  return Math.ceil((start.getTime() - now.getTime()) / 60_000);
}

function tvSectionName(value) {
  return cleanText(value, 120) || "Activity";
}

export function getTvDisplayData({ now = new Date(), leadMinutes = TV_LEAD_MINUTES } = {}) {
  const dashboard = getDashboardData();
  const leadWindowEnd = addMinutes(now, Number(leadMinutes) || TV_LEAD_MINUTES);
  const activityNames = new Set(
    dashboard.activities
      .filter((activity) => Boolean(activity.active) && Boolean(activity.time_limit_enabled))
      .map((activity) => tvSectionName(activity.name))
  );
  const upcoming = dashboard.scheduledItems
    .filter((item) => item.is_timed && item.status === "Waiting" && item.scheduled_start)
    .map((item) => {
      const scheduledStart = parseStoredDate(item.scheduled_start);
      const scheduledEnd = parseStoredDate(item.scheduled_end);
      if (Number.isNaN(scheduledStart.getTime()) || scheduledStart > leadWindowEnd) return null;
      const state = scheduledStart <= now ? "ready" : "soon";
      activityNames.add(tvSectionName(item.activity_name));
      return {
        daily_number: item.daily_number,
        guest_display_name: tvGuestDisplayName(item),
        activity_name: tvSectionName(item.activity_name),
        scheduled_start: scheduledStart.toISOString(),
        scheduled_end: Number.isNaN(scheduledEnd.getTime()) ? "" : scheduledEnd.toISOString(),
        starts_in_minutes: minutesUntil(scheduledStart, now),
        state,
        status: item.status
      };
    })
    .filter(Boolean)
    .toSorted((a, b) => {
      if (a.state !== b.state) return a.state === "ready" ? -1 : 1;
      return new Date(a.scheduled_start) - new Date(b.scheduled_start);
    });

  const itemsByActivity = upcoming.reduce((acc, item) => {
    if (!acc.has(item.activity_name)) acc.set(item.activity_name, []);
    acc.get(item.activity_name).push(item);
    return acc;
  }, new Map());

  const activitySections = [...activityNames]
    .toSorted((a, b) => a.localeCompare(b))
    .map((activityName) => ({
      activity_name: activityName,
      items: itemsByActivity.get(activityName) || []
    }));

  return {
    generated_at: now.toISOString(),
    lead_minutes: Number(leadMinutes) || TV_LEAD_MINUTES,
    activity_sections: activitySections,
    upcoming
  };
}

export function updateScheduledItemStatus(id, status) {
  ensureCurrentDashboardDay();
  if (!VALID_STATUSES.has(status)) {
    const error = new Error("Status must be Waiting, In Progress, Completed, or Skipped.");
    error.status = 400;
    throw error;
  }
  const item = one("SELECT * FROM scheduled_activity_items WHERE id = ?", [id]);
  if (!item) {
    const error = new Error("Activity request not found.");
    error.status = 404;
    throw error;
  }

  const transaction = db.transaction(() => {
    if (status === "In Progress" && item.status !== "In Progress") {
      const capacity = one("SELECT capacity FROM activities WHERE id = ?", [
        item.activity_id
      ])?.capacity;
      if (capacity) {
        const running = runningForActivity(item.activity_id);
        if (running.length >= capacity)
          throw Object.assign(
            new Error("All spots are busy. Complete or skip a guest before starting another."),
            { status: 409 }
          );
        if (!item.is_timed) {
          const occupied = new Set(running.map((row) => row.room_number));
          let spot = 1;
          while (occupied.has(spot)) spot++;
          db.prepare("UPDATE scheduled_activity_items SET room_number=? WHERE id=?").run(spot, id);
        }
      }
    }
    if (status === "In Progress" && item.is_timed && item.status !== "In Progress") {
      const settings = getSettings();
      const repairedItems = repairScheduleAfterMove({
        items: getActiveScheduledItems(),
        itemId: id,
        starting: true,
        targetStart: new Date(),
        bufferMinutes: settings.buffer_minutes,
        settings
      });
      const update = db.prepare(
        `UPDATE scheduled_activity_items
         SET status = ?, scheduled_start = ?, scheduled_end = ?, room_number = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      );
      repairedItems.forEach((candidate) => {
        update.run(
          Number(candidate.id) === Number(id) ? "In Progress" : candidate.status,
          candidate.scheduled_start,
          candidate.scheduled_end,
          candidate.room_number,
          candidate.id
        );
      });
    } else if (FINAL_STATUSES.has(status) && item.is_timed) {
      const repairedItems = compactScheduleAfterFinalStatus({
        items: getScheduledItemsForActiveCheckIns(),
        itemId: id,
        status,
        bufferMinutes: getSettings().buffer_minutes,
        settings: getSettings()
      });
      const update = db.prepare(
        `UPDATE scheduled_activity_items
         SET status = ?, scheduled_start = ?, scheduled_end = ?, room_number = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      );
      repairedItems.forEach((candidate) => {
        update.run(
          candidate.status,
          candidate.scheduled_start,
          candidate.scheduled_end,
          candidate.room_number,
          candidate.id
        );
      });
    } else {
      db.prepare(
        `UPDATE scheduled_activity_items
         SET status = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(status, id);
    }
    db.prepare(
      `INSERT INTO status_history (scheduled_item_id, old_status, new_status)
       VALUES (?, ?, ?)`
    ).run(id, item.status, status);
    const remaining = one(
      `SELECT COUNT(*) AS count
       FROM scheduled_activity_items
       WHERE check_in_id = ? AND status IN ('Waiting', 'In Progress')`,
      [item.check_in_id]
    ).count;
    if (remaining === 0) {
      db.prepare(
        `UPDATE check_ins
         SET status = 'completed', completed_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(item.check_in_id);
    }
  });
  transaction();
  return normalizeScheduledItem(one("SELECT * FROM scheduled_activity_items WHERE id = ?", [id]));
}

export function moveScheduledItem(id, direction) {
  const item = one("SELECT * FROM scheduled_activity_items WHERE id = ?", [id]);
  if (!item?.is_timed) {
    const error = new Error("This activity does not use scheduled time.");
    error.status = 409;
    throw error;
  }
  const minutes = direction === "earlier" ? -5 : 5;
  return rescheduleScheduledItem(id, addMinutes(parseStoredDate(item.scheduled_start), minutes));
}

export function rescheduleScheduledItem(id, targetStartValue) {
  ensureCurrentDashboardDay();
  const item = one("SELECT * FROM scheduled_activity_items WHERE id = ?", [id]);
  if (!item) {
    const error = new Error("Activity request not found.");
    error.status = 404;
    throw error;
  }
  if (!item.is_timed) {
    const error = new Error("This activity does not use scheduled time.");
    error.status = 409;
    throw error;
  }
  const targetStart = new Date(targetStartValue);
  if (Number.isNaN(targetStart.getTime())) {
    const error = new Error("Provide a valid target start time.");
    error.status = 400;
    throw error;
  }
  const settings = getSettings();
  const repairedItems = repairScheduleAfterMove({
    items: getActiveScheduledItems(),
    itemId: id,
    targetStart,
    bufferMinutes: settings.buffer_minutes,
    settings
  });
  const transaction = db.transaction(() => {
    const update = db.prepare(
      `UPDATE scheduled_activity_items
       SET scheduled_start = ?, scheduled_end = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ?`
    );
    repairedItems.forEach((candidate) => {
      update.run(candidate.scheduled_start, candidate.scheduled_end, candidate.id);
    });
  });
  transaction();
  return normalizeScheduledItem(one("SELECT * FROM scheduled_activity_items WHERE id = ?", [id]));
}

export function reorderCheckInItems(checkInId, orderedIds) {
  ensureCurrentDashboardDay();
  const timedItems = rows(
    `SELECT *, (SELECT capacity FROM activities WHERE id=scheduled_activity_items.activity_id) AS capacity FROM scheduled_activity_items
     WHERE check_in_id = ? AND is_timed = 1`,
    [checkInId]
  );
  if (timedItems.some((item) => item.status !== "Waiting")) {
    throw Object.assign(new Error("Only waiting activities can be reordered."), { status: 409 });
  }
  const knownIds = new Set(timedItems.map((item) => Number(item.id)));
  if (
    !Array.isArray(orderedIds) ||
    orderedIds.length !== timedItems.length ||
    orderedIds.some((id) => !knownIds.has(Number(id)))
  ) {
    const error = new Error("The reorder list must include every timed activity for this guest.");
    error.status = 400;
    throw error;
  }
  const ordered = orderedIds.map((id) => timedItems.find((item) => Number(item.id) === Number(id)));
  const settings = getSettings();
  const firstStart = new Date(
    Math.min(...timedItems.map((item) => parseStoredDate(item.scheduled_start).getTime()))
  );
  const otherActiveItems = getActiveScheduledItems().filter(
    (item) => Number(item.check_in_id) !== Number(checkInId)
  );
  const rescheduled = scheduleActivities({
    activities: ordered.map((item) => ({
      id: item.activity_id,
      capacity: item.capacity,
      name: item.activity_name,
      duration_minutes: item.duration_minutes,
      time_limit_enabled: true,
      availability_window_enabled: Boolean(item.activity_window_enabled),
      availability_start: item.activity_start_time,
      availability_end: item.activity_end_time,
      alarm_enabled: item.alarm_enabled,
      alarm_minutes_before: item.alarm_minutes_before
    })),
    guestId: ordered[0]?.guest_id,
    existingItems: otherActiveItems,
    bufferMinutes: settings.buffer_minutes,
    now: new Date(Math.max(firstStart.getTime(), Date.now())),
    preserveOrder: true,
    settings
  });
  const transaction = db.transaction(() => {
    ordered.forEach((item, index) => {
      const scheduled = rescheduled[index];
      db.prepare(
        `UPDATE scheduled_activity_items
         SET sort_order = ?, scheduled_start = ?, scheduled_end = ?, room_number = ?, updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(
        index + 1,
        scheduled.scheduled_start,
        scheduled.scheduled_end,
        scheduled.room_number,
        item.id
      );
    });
  });
  transaction();
  return getCheckIn(checkInId);
}

export function clearCheckIn(id) {
  ensureCurrentDashboardDay();
  const checkIn = one("SELECT id FROM check_ins WHERE id = ?", [id]);
  if (!checkIn) {
    const error = new Error("Check-in not found.");
    error.status = 404;
    throw error;
  }
  db.prepare(
    `UPDATE check_ins
     SET status = 'cleared', cleared_at = CURRENT_TIMESTAMP
     WHERE id = ?`
  ).run(id);
  return true;
}

export function resetDailyData({ seedDemo = false } = {}) {
  const transaction = db.transaction(() => {
    if (seedDemo) {
      db.prepare("DELETE FROM status_history").run();
      db.prepare("DELETE FROM scheduled_activity_items").run();
      db.prepare("DELETE FROM check_ins").run();
      db.prepare("DELETE FROM guests").run();
    } else {
      db.prepare(
        `UPDATE check_ins
         SET status = 'cleared', cleared_at = CURRENT_TIMESTAMP
         WHERE status = 'active'`
      ).run();
    }
    setCurrentDashboardDayStart();
  });
  transaction();
  if (seedDemo) seedDemoCheckIns();
  return getDashboardData();
}

export function clearActiveCheckIns() {
  ensureCurrentDashboardDay();
  db.prepare(
    `UPDATE check_ins
     SET status = 'cleared', cleared_at = CURRENT_TIMESTAMP
     WHERE status = 'active'`
  ).run();
  return getDashboardData();
}

export function seedDemoCheckIns() {
  const activities = getActivities();
  const byName = new Map(activities.map((activity) => [activity.name, activity.id]));
  const samples = [
    {
      firstName: "Maya",
      lastName: "Johnson",
      language: "en",
      activities: ["Meal / Snacks", "Mail Pickup", "Rest Area"]
    },
    {
      firstName: "Ari",
      lastName: "Lee",
      language: "en",
      activities: ["Shower", "Meal / Snacks", "Phone Charging"]
    },
    {
      firstName: "Samira",
      lastName: "Ahmed",
      language: "so",
      activities: ["Laundry", "Clothing / Fresh Clothes", "Housing Help"]
    }
  ];
  samples.forEach((sample) => {
    createCheckIn({
      language: sample.language,
      activityIds: sample.activities.map((name) => byName.get(name)).filter(Boolean),
      signIn: {
        mode: "sign_up",
        firstName: sample.firstName,
        lastName: sample.lastName
      }
    });
  });
}

export function getDailyTotals() {
  ensureCurrentDashboardDay();
  const { dashboardDayStart, checkInIdFloor } = getCurrentDashboardDayContext();
  const currentDayWhere = checkInIdFloor > 0 ? "ci.id > ?" : "ci.checked_in_at >= ?";
  const currentDayParameter =
    checkInIdFloor > 0 ? checkInIdFloor : formatSqliteUtcTimestamp(dashboardDayStart);
  const checkInsToday = rows(
    `SELECT ci.id, ci.status, ci.checked_in_at, g.first_name, g.last_name
     FROM check_ins ci
     JOIN guests g ON g.id = ci.guest_id
     WHERE ${currentDayWhere}`,
    [currentDayParameter]
  );
  const itemsToday = rows(
    `SELECT sai.activity_name, sai.status, sai.check_in_id, ci.checked_in_at
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     WHERE ${currentDayWhere}`,
    [currentDayParameter]
  );
  const activityCounts = new Map();
  itemsToday.forEach((item) => {
    activityCounts.set(item.activity_name, (activityCounts.get(item.activity_name) || 0) + 1);
  });
  return {
    guestsCheckedIn: checkInsToday.length,
    completedActivities: itemsToday.filter((item) => item.status === "Completed").length,
    skippedActivities: itemsToday.filter((item) => item.status === "Skipped").length,
    activeGuests: checkInsToday
      .filter((row) => row.status === "active")
      .map((row) => `${row.first_name} ${row.last_name}`),
    mostRequestedActivities: [...activityCounts.entries()]
      .map(([name, count]) => ({ name, count }))
      .toSorted((a, b) => b.count - a.count || a.name.localeCompare(b.name))
      .slice(0, 5)
  };
}

function roundToOneDecimal(value) {
  return Math.round(value * 10) / 10;
}

function buildActivityDurationAnalytics(details = []) {
  const requestTotals = details.reduce((acc, item) => {
    const activityName = item.activity_name || "Activity";
    if (!acc.has(activityName)) {
      acc.set(activityName, {
        activity: activityName,
        requests: 0,
        uniqueGuests: new Set()
      });
    }
    const total = acc.get(activityName);
    total.requests += 1;
    total.uniqueGuests.add(item.guest_id);
    return acc;
  }, new Map());

  const completedItems = details.filter((item) => item.status === "Completed");
  const itemIds = completedItems.map((item) => Number(item.id)).filter(Boolean);

  const historyRows =
    itemIds.length === 0
      ? []
      : rows(
          `SELECT scheduled_item_id, new_status, changed_at
           FROM status_history
           WHERE scheduled_item_id IN (${itemIds.map(() => "?").join(",")})
             AND new_status IN ('In Progress', 'Completed')
           ORDER BY scheduled_item_id, datetime(changed_at), id`,
          itemIds
        );
  const historyByItem = historyRows.reduce((acc, row) => {
    const itemId = Number(row.scheduled_item_id);
    if (!acc.has(itemId)) acc.set(itemId, []);
    acc.get(itemId).push(row);
    return acc;
  }, new Map());

  const activityDurations = completedItems
    .map((item) => {
      const history = historyByItem.get(Number(item.id)) || [];
      let currentStart = null;
      let measuredStart = null;
      let measuredEnd = null;
      for (const entry of history) {
        if (entry.new_status === "In Progress") {
          currentStart = parseStoredDate(entry.changed_at);
        }
        if (entry.new_status === "Completed" && currentStart) {
          measuredStart = currentStart;
          measuredEnd = parseStoredDate(entry.changed_at);
          currentStart = null;
        }
      }
      if (
        !measuredStart ||
        !measuredEnd ||
        Number.isNaN(measuredStart.getTime()) ||
        Number.isNaN(measuredEnd.getTime()) ||
        measuredEnd < measuredStart
      ) {
        return null;
      }
      const scheduledStart = parseStoredDate(item.scheduled_start);
      const scheduledEnd = parseStoredDate(item.scheduled_end);
      const scheduledMinutes = item.is_timed
        ? Number(item.duration_minutes) ||
          (Number.isNaN(scheduledStart.getTime()) || Number.isNaN(scheduledEnd.getTime())
            ? 0
            : Math.round((scheduledEnd.getTime() - scheduledStart.getTime()) / 60_000))
        : null;
      const actualMinutes = Math.max(
        0,
        roundToOneDecimal((measuredEnd.getTime() - measuredStart.getTime()) / 60_000)
      );
      const differenceMinutes =
        scheduledMinutes === null ? null : roundToOneDecimal(actualMinutes - scheduledMinutes);
      return {
        itemId: item.id,
        date: formatDateKey(parseStoredDate(item.checked_in_at)),
        activity: item.activity_name,
        guestName: item.guest_name,
        firstName: item.first_name,
        lastName: item.last_name,
        startedAt: measuredStart.toISOString(),
        completedAt: measuredEnd.toISOString(),
        startedAtDisplay: formatLocalDateTime(measuredStart),
        completedAtDisplay: formatLocalDateTime(measuredEnd),
        scheduledMinutes,
        actualMinutes,
        differenceMinutes
      };
    })
    .filter(Boolean)
    .toSorted(
      (a, b) =>
        a.activity.localeCompare(b.activity) ||
        new Date(a.startedAt) - new Date(b.startedAt) ||
        a.guestName.localeCompare(b.guestName)
    );

  const totalsByActivity = [...requestTotals.values()].reduce((acc, row) => {
    acc.set(row.activity, {
      activity: row.activity,
      requests: row.requests,
      uniqueGuests: row.uniqueGuests.size,
      sessions: 0,
      totalActualMinutes: 0,
      totalScheduledMinutes: 0,
      scheduledSessionCount: 0,
      shortestMinutes: null,
      longestMinutes: null
    });
    return acc;
  }, new Map());

  activityDurations.forEach((row) => {
    if (!totalsByActivity.has(row.activity)) {
      totalsByActivity.set(row.activity, {
        activity: row.activity,
        requests: 0,
        uniqueGuests: 0,
        sessions: 0,
        totalActualMinutes: 0,
        totalScheduledMinutes: 0,
        scheduledSessionCount: 0,
        shortestMinutes: null,
        longestMinutes: null
      });
    }
    const total = totalsByActivity.get(row.activity);
    total.sessions += 1;
    total.totalActualMinutes += row.actualMinutes;
    if (row.scheduledMinutes !== null) {
      total.totalScheduledMinutes += row.scheduledMinutes;
      total.scheduledSessionCount += 1;
    }
    total.shortestMinutes =
      total.shortestMinutes === null
        ? row.actualMinutes
        : Math.min(total.shortestMinutes, row.actualMinutes);
    total.longestMinutes =
      total.longestMinutes === null
        ? row.actualMinutes
        : Math.max(total.longestMinutes, row.actualMinutes);
  });

  const activityDurationTotals = [...totalsByActivity.values()]
    .map((item) => {
      const averageActualMinutes =
        item.sessions === 0 ? 0 : roundToOneDecimal(item.totalActualMinutes / item.sessions);
      const averageScheduledMinutes =
        item.scheduledSessionCount === 0
          ? null
          : roundToOneDecimal(item.totalScheduledMinutes / item.scheduledSessionCount);
      return {
        activity: item.activity,
        requests: item.requests,
        uniqueGuests: item.uniqueGuests,
        sessions: item.sessions,
        averageActualMinutes,
        shortestMinutes:
          item.shortestMinutes === null ? 0 : roundToOneDecimal(item.shortestMinutes),
        longestMinutes: item.longestMinutes === null ? 0 : roundToOneDecimal(item.longestMinutes),
        averageScheduledMinutes,
        averageDifferenceMinutes:
          averageScheduledMinutes === null
            ? null
            : roundToOneDecimal(averageActualMinutes - averageScheduledMinutes)
      };
    })
    .toSorted(
      (a, b) =>
        b.requests - a.requests ||
        b.averageActualMinutes - a.averageActualMinutes ||
        a.activity.localeCompare(b.activity)
    );

  return { activityDurations, activityDurationTotals };
}

export function getAnalyticsReport({ period = "day", date } = {}) {
  const bounds = getReportBounds(period, date);
  const rangeParameters = [
    formatSqliteUtcTimestamp(bounds.start),
    formatSqliteUtcTimestamp(bounds.end)
  ];
  const details = rows(
    `SELECT
       sai.id, sai.activity_name, sai.status, sai.scheduled_start, sai.scheduled_end,
       sai.duration_minutes, sai.is_timed, ci.guest_id, ci.sign_in_type,
       ci.checked_in_at, ci.status AS check_in_status, g.first_name, g.last_name
     FROM scheduled_activity_items sai
     JOIN check_ins ci ON ci.id = sai.check_in_id
     JOIN guests g ON g.id = ci.guest_id
     WHERE ci.checked_in_at >= ? AND ci.checked_in_at < ?
     ORDER BY datetime(ci.checked_in_at), sai.activity_name`,
    rangeParameters
  ).map((row) => normalizeScheduledItem(attachGuestSummary(row)));
  const durationAnalytics = buildActivityDurationAnalytics(details);
  const durationByItemId = new Map(
    durationAnalytics.activityDurations.map((item) => [Number(item.itemId), item])
  );
  const checkIns = rows(
    `SELECT ci.*, g.first_name, g.last_name
     FROM check_ins ci
     JOIN guests g ON g.id = ci.guest_id
     WHERE ci.checked_in_at >= ? AND ci.checked_in_at < ?
     ORDER BY datetime(ci.checked_in_at), g.last_name, g.first_name`,
    rangeParameters
  ).map(attachGuestSummary);
  const activityMap = new Map();
  const dayMap = new Map();
  const peopleMap = new Map();
  const dailyGuestMap = new Map(
    enumerateReportDates(bounds).map((date) => [
      date,
      {
        date,
        checkIns: 0,
        uniqueGuests: new Set(),
        guestNames: new Set(),
        newSignUps: 0,
        returningSignIns: 0,
        activityRequests: 0,
        completed: 0,
        skipped: 0
      }
    ])
  );
  const statusTotals = { Waiting: 0, "In Progress": 0, Completed: 0, Skipped: 0 };

  checkIns.forEach((row) => {
    const checkInDate = formatDateKey(parseStoredDate(row.checked_in_at));
    const dailyGuest = dailyGuestMap.get(checkInDate);
    if (dailyGuest) {
      dailyGuest.checkIns += 1;
      dailyGuest.uniqueGuests.add(row.guest_id);
      dailyGuest.guestNames.add(row.guest_name);
      if (row.sign_in_type === "sign_up") dailyGuest.newSignUps += 1;
      if (row.sign_in_type === "sign_in") dailyGuest.returningSignIns += 1;
    }
    if (!peopleMap.has(row.guest_id)) {
      peopleMap.set(row.guest_id, {
        guestId: row.guest_id,
        guestName: row.guest_name,
        firstName: row.first_name,
        lastName: row.last_name,
        checkIns: 0,
        activityRequests: 0,
        activities: new Set(),
        visitDates: new Set(),
        firstCheckIn: parseStoredDate(row.checked_in_at),
        lastCheckIn: parseStoredDate(row.checked_in_at)
      });
    }
    const person = peopleMap.get(row.guest_id);
    const checkedInAt = parseStoredDate(row.checked_in_at);
    person.checkIns += 1;
    person.visitDates.add(checkInDate);
    if (checkedInAt < person.firstCheckIn) person.firstCheckIn = checkedInAt;
    if (checkedInAt > person.lastCheckIn) person.lastCheckIn = checkedInAt;
  });

  details.forEach((row) => {
    const checkInDate = formatDateKey(parseStoredDate(row.checked_in_at));
    const dailyGuest = dailyGuestMap.get(checkInDate);
    if (dailyGuest) {
      dailyGuest.activityRequests += 1;
      if (row.status === "Completed") dailyGuest.completed += 1;
      if (row.status === "Skipped") dailyGuest.skipped += 1;
    }
    const person = peopleMap.get(row.guest_id);
    if (person) {
      person.activityRequests += 1;
      person.activities.add(row.activity_name);
    }
    if (!activityMap.has(row.activity_name)) {
      activityMap.set(row.activity_name, {
        activity: row.activity_name,
        requests: 0,
        waiting: 0,
        inProgress: 0,
        completed: 0,
        skipped: 0,
        guests: new Set()
      });
    }
    const activity = activityMap.get(row.activity_name);
    activity.requests += 1;
    activity.guests.add(row.guest_id);
    if (row.status === "Waiting") activity.waiting += 1;
    if (row.status === "In Progress") activity.inProgress += 1;
    if (row.status === "Completed") activity.completed += 1;
    if (row.status === "Skipped") activity.skipped += 1;
    if (statusTotals[row.status] !== undefined) statusTotals[row.status] += 1;

    const day = formatDateKey(parseStoredDate(row.checked_in_at));
    const dailyKey = `${day}|${row.activity_name}`;
    if (!dayMap.has(dailyKey)) {
      dayMap.set(dailyKey, {
        date: day,
        activity: row.activity_name,
        requests: 0,
        completed: 0,
        skipped: 0
      });
    }
    const daily = dayMap.get(dailyKey);
    daily.requests += 1;
    if (row.status === "Completed") daily.completed += 1;
    if (row.status === "Skipped") daily.skipped += 1;
  });

  const activityTotals = [...activityMap.values()]
    .map((item) => ({
      activity: item.activity,
      requests: item.requests,
      uniqueGuests: item.guests.size,
      waiting: item.waiting,
      inProgress: item.inProgress,
      completed: item.completed,
      skipped: item.skipped
    }))
    .toSorted((a, b) => b.requests - a.requests || a.activity.localeCompare(b.activity));
  const dailyActivityTotals = [...dayMap.values()].toSorted(
    (a, b) => a.date.localeCompare(b.date) || a.activity.localeCompare(b.activity)
  );
  const people = [...peopleMap.values()]
    .map((person) => ({
      guestId: person.guestId,
      guestName: person.guestName,
      firstName: person.firstName,
      lastName: person.lastName,
      checkIns: person.checkIns,
      activityRequests: person.activityRequests,
      activities: [...person.activities].toSorted().join(", "),
      daysVisited: person.visitDates.size,
      visitDates: [...person.visitDates].toSorted().join(", "),
      firstCheckIn: formatLocalDateTime(person.firstCheckIn),
      lastCheckIn: formatLocalDateTime(person.lastCheckIn)
    }))
    .toSorted(
      (a, b) => a.lastName.localeCompare(b.lastName) || a.firstName.localeCompare(b.firstName)
    );
  const dailySummaries = [...dailyGuestMap.values()].map((day) => ({
    date: day.date,
    checkIns: day.checkIns,
    uniqueGuests: day.uniqueGuests.size,
    guestNames: [...day.guestNames].toSorted().join(", "),
    newSignUps: day.newSignUps,
    returningSignIns: day.returningSignIns,
    activityRequests: day.activityRequests,
    completed: day.completed,
    skipped: day.skipped
  }));
  const measuredCompletedActivities = durationAnalytics.activityDurations.length;
  const averageActualDurationMinutes =
    measuredCompletedActivities === 0
      ? 0
      : roundToOneDecimal(
          durationAnalytics.activityDurations.reduce(
            (total, item) => total + item.actualMinutes,
            0
          ) / measuredCompletedActivities
        );

  return {
    period: bounds.period,
    requestedDate: bounds.requestedDate,
    start: bounds.start.toISOString(),
    end: bounds.end.toISOString(),
    label: bounds.label,
    summary: {
      guestsCheckedIn: checkIns.length,
      newSignUps: checkIns.filter((row) => row.sign_in_type === "sign_up").length,
      returningSignIns: checkIns.filter((row) => row.sign_in_type === "sign_in").length,
      uniqueKnownGuests: new Set(checkIns.map((row) => row.guest_id)).size,
      activityRequests: details.length,
      completedActivities: statusTotals.Completed,
      skippedActivities: statusTotals.Skipped,
      measuredCompletedActivities,
      averageActualDurationMinutes,
      mostRequestedActivity: activityTotals[0]?.activity || "None"
    },
    statusTotals,
    activityTotals,
    activityDurations: durationAnalytics.activityDurations,
    activityDurationTotals: durationAnalytics.activityDurationTotals,
    dailyActivityTotals,
    dailySummaries,
    people,
    details: details.map((row) => ({
      ...row,
      actual_duration_minutes: durationByItemId.get(Number(row.id))?.actualMinutes ?? "",
      actual_started_at_display: durationByItemId.get(Number(row.id))?.startedAtDisplay ?? "",
      actual_completed_at_display: durationByItemId.get(Number(row.id))?.completedAtDisplay ?? "",
      actual_difference_minutes: durationByItemId.get(Number(row.id))?.differenceMinutes ?? "",
      date: formatDateKey(parseStoredDate(row.checked_in_at)),
      scheduled_start_display: row.scheduled_start
        ? formatLocalDateTime(parseStoredDate(row.scheduled_start))
        : "Untimed",
      scheduled_end_display: row.scheduled_end
        ? formatLocalDateTime(parseStoredDate(row.scheduled_end))
        : "Untimed",
      checked_in_display: formatLocalDateTime(parseStoredDate(row.checked_in_at))
    })),
    checkIns: checkIns.map((row) => ({
      ...row,
      date: formatDateKey(parseStoredDate(row.checked_in_at)),
      checked_in_display: formatLocalDateTime(parseStoredDate(row.checked_in_at))
    }))
  };
}

export function createAnalyticsWorkbook({ period = "day", date } = {}) {
  const report = getAnalyticsReport({ period, date });
  return {
    filename: `listening-house-analytics-${report.period}-${report.requestedDate}.xlsx`,
    buffer: createWorkbookBuffer([
      {
        name: "Summary",
        rows: [
          ["Listening House Guest Check-In Analytics"],
          ["Requested Report Date", report.requestedDate],
          ["Report Period", report.period],
          ["Report Range", report.label],
          ["Guests Checked In", report.summary.guestsCheckedIn],
          ["New Sign-Ups", report.summary.newSignUps],
          ["Returning Sign-Ins", report.summary.returningSignIns],
          ["Unique Guests", report.summary.uniqueKnownGuests],
          ["Activity Requests", report.summary.activityRequests],
          ["Completed Activities", report.summary.completedActivities],
          ["Skipped Activities", report.summary.skippedActivities],
          ["Measured Completed Activities", report.summary.measuredCompletedActivities],
          ["Average Actual Duration Minutes", report.summary.averageActualDurationMinutes],
          ["Most Requested Activity", report.summary.mostRequestedActivity]
        ]
      },
      {
        name: "People",
        rows: [
          [
            "Guest Name",
            "First Name",
            "Last Name",
            "Check-Ins",
            "Activity Requests",
            "Activities Used",
            "Days Visited",
            "Visit Dates",
            "First Check-In",
            "Last Check-In"
          ],
          ...report.people.map((person) => [
            person.guestName,
            person.firstName,
            person.lastName,
            person.checkIns,
            person.activityRequests,
            person.activities,
            person.daysVisited,
            person.visitDates,
            person.firstCheckIn,
            person.lastCheckIn
          ])
        ]
      },
      {
        name: "Guests by Day",
        rows: [
          [
            "Date",
            "Check-Ins",
            "Different People",
            "Guest Names",
            "New Sign-Ups",
            "Returning Sign-Ins",
            "Activity Requests",
            "Completed",
            "Skipped"
          ],
          ...report.dailySummaries.map((day) => [
            day.date,
            day.checkIns,
            day.uniqueGuests,
            day.guestNames,
            day.newSignUps,
            day.returningSignIns,
            day.activityRequests,
            day.completed,
            day.skipped
          ])
        ]
      },
      {
        name: "Activity Totals",
        rows: [
          [
            "Activity",
            "Requests",
            "Unique Guests",
            "Waiting",
            "In Progress",
            "Completed",
            "Skipped",
            "Measured Sessions",
            "Average Actual Minutes",
            "Shortest Actual Minutes",
            "Longest Actual Minutes"
          ],
          ...report.activityTotals.map((item) => [
            item.activity,
            item.requests,
            item.uniqueGuests,
            item.waiting,
            item.inProgress,
            item.completed,
            item.skipped,
            report.activityDurationTotals.find((duration) => duration.activity === item.activity)
              ?.sessions || 0,
            report.activityDurationTotals.find((duration) => duration.activity === item.activity)
              ?.averageActualMinutes || "",
            report.activityDurationTotals.find((duration) => duration.activity === item.activity)
              ?.shortestMinutes || "",
            report.activityDurationTotals.find((duration) => duration.activity === item.activity)
              ?.longestMinutes || ""
          ])
        ]
      },
      {
        name: "Activity Durations",
        rows: [
          [
            "Date",
            "Activity",
            "Guest Name",
            "Started",
            "Completed",
            "Scheduled Minutes",
            "Actual Minutes",
            "Difference Minutes"
          ],
          ...report.activityDurations.map((item) => [
            item.date,
            item.activity,
            item.guestName,
            item.startedAtDisplay,
            item.completedAtDisplay,
            item.scheduledMinutes ?? "",
            item.actualMinutes,
            item.differenceMinutes ?? ""
          ])
        ]
      },
      {
        name: "Daily Activity Counts",
        rows: [
          ["Date", "Activity", "Requests", "Completed", "Skipped"],
          ...report.dailyActivityTotals.map((item) => [
            item.date,
            item.activity,
            item.requests,
            item.completed,
            item.skipped
          ])
        ]
      },
      {
        name: "Activity Details",
        rows: [
          [
            "Date",
            "Guest Name",
            "First Name",
            "Last Name",
            "Sign-In Type",
            "Activity",
            "Status",
            "Timing",
            "Scheduled Start",
            "Scheduled End",
            "Checked In"
          ],
          ...report.details.map((item) => [
            item.date,
            item.guest_name,
            item.first_name,
            item.last_name,
            formatSignInType(item.sign_in_type),
            item.activity_name,
            item.status,
            item.is_timed ? `${item.duration_minutes} minutes` : "Untimed",
            item.scheduled_start_display,
            item.scheduled_end_display,
            item.checked_in_display
          ])
        ]
      },
      {
        name: "Check Ins",
        rows: [
          [
            "Date",
            "Guest Name",
            "First Name",
            "Last Name",
            "Sign-In Type",
            "Language",
            "Check-In Status",
            "Checked In"
          ],
          ...report.checkIns.map((item) => [
            item.date,
            item.guest_name,
            item.first_name,
            item.last_name,
            formatSignInType(item.sign_in_type),
            item.language,
            item.status,
            item.checked_in_display
          ])
        ]
      }
    ])
  };
}

export function getDataDeletionSettings(now = new Date()) {
  const monthDay = normalizeMonthDay(getSettingValue("yearly_data_deletion_month_day"), "01-01");
  const storedDate = getSettingValue("yearly_data_deletion_date");
  const date = normalizeDeletionDate(
    storedDate,
    deletionDateFromMonthDay(now.getFullYear(), monthDay)
  );
  const legacyLastRunYear = getSettingValue("yearly_data_deletion_last_run_year");
  const lastRunDate = getSettingValue("yearly_data_deletion_last_run_date");
  const settings = {
    enabled: getSettingValue("yearly_data_deletion_enabled") === "1",
    date,
    month_day: date.slice(5),
    time: normalizeClockTime(getSettingValue("yearly_data_deletion_time"), "03:00"),
    last_run_year: legacyLastRunYear,
    last_run_date:
      lastRunDate || (!storedDate && legacyLastRunYear === date.slice(0, 4) ? date : "")
  };
  return {
    ...settings,
    warning: getDataDeletionWarning(settings, now)
  };
}

export function updateDataDeletionSettings(payload = {}) {
  const transaction = db.transaction(() => {
    if (payload.enabled !== undefined) {
      setSettingValue("yearly_data_deletion_enabled", payload.enabled ? "1" : "0");
    }
    if (payload.date !== undefined) {
      const fallbackDate = getDataDeletionSettings().date;
      const date = normalizeDeletionDate(payload.date, fallbackDate);
      setSettingValue("yearly_data_deletion_date", date);
      setSettingValue("yearly_data_deletion_month_day", date.slice(5));
    } else if (payload.month_day !== undefined) {
      const monthDay = normalizeMonthDay(payload.month_day, "01-01");
      setSettingValue("yearly_data_deletion_month_day", monthDay);
      setSettingValue(
        "yearly_data_deletion_date",
        deletionDateFromMonthDay(new Date().getFullYear(), monthDay)
      );
    }
    if (payload.time !== undefined) {
      setSettingValue("yearly_data_deletion_time", normalizeClockTime(payload.time, "03:00"));
    }
  });
  transaction();
  return getDataDeletionSettings();
}

export function getDataDeletionWarning(settings = getDataDeletionSettings(), now = new Date()) {
  if (!settings.enabled) return null;
  const scheduledAt = scheduledDeletionDate(settings);
  const warningStartsAt = new Date(scheduledAt);
  warningStartsAt.setDate(warningStartsAt.getDate() - 14);
  const alreadyRan = String(settings.last_run_date || "") === settings.date;
  if (alreadyRan || now < warningStartsAt) return null;
  const daysRemaining = Math.max(0, Math.ceil((scheduledAt - now) / 86_400_000));
  const scheduledText = `${formatLocalDateOnly(scheduledAt)} at ${formatLocalTime(scheduledAt)}`;
  return {
    scheduled_at: scheduledAt.toISOString(),
    warning_starts_at: warningStartsAt.toISOString(),
    days_remaining: daysRemaining,
    message:
      daysRemaining === 0
        ? `Yearly data deletion is scheduled for today at ${formatLocalTime(
            scheduledAt
          )}. Guest history and spreadsheet archives will be deleted.`
        : `Yearly data deletion is scheduled for ${scheduledText}, in ${daysRemaining} day${
            daysRemaining === 1 ? "" : "s"
          }. Guest history and spreadsheet archives will be deleted.`
  };
}

export function runDueYearlyDataDeletion({ now = new Date() } = {}) {
  const settings = getDataDeletionSettings(now);
  if (!settings.enabled) return null;
  const scheduledAt = scheduledDeletionDate(settings);
  if (String(settings.last_run_date || "") === settings.date) return null;
  if (now < scheduledAt) return null;
  return runYearlyDataDeletion({ now, reason: "scheduled", scheduledDate: settings.date });
}

export function runYearlyDataDeletion({
  now = new Date(),
  reason = "manual",
  scheduledDate = formatDateKey(now)
} = {}) {
  const deletedFiles = clearExportFiles();
  const deleted = db.transaction(() => {
    const before = {
      guests: one("SELECT COUNT(*) AS count FROM guests").count,
      checkIns: one("SELECT COUNT(*) AS count FROM check_ins").count,
      scheduledItems: one("SELECT COUNT(*) AS count FROM scheduled_activity_items").count,
      statusHistory: one("SELECT COUNT(*) AS count FROM status_history").count,
      archives: one("SELECT COUNT(*) AS count FROM daily_export_archives").count
    };
    db.prepare("DELETE FROM status_history").run();
    db.prepare("DELETE FROM scheduled_activity_items").run();
    db.prepare("DELETE FROM check_ins").run();
    db.prepare("DELETE FROM guests").run();
    db.prepare("DELETE FROM daily_export_archives").run();
    setCurrentDashboardDayStart(now, { useCheckInFloor: false });
    setSettingValue("yearly_data_deletion_last_run_year", String(now.getFullYear()));
    setSettingValue("yearly_data_deletion_last_run_date", scheduledDate);
    return before;
  })();
  return {
    ok: true,
    reason,
    ran_at: now.toISOString(),
    deleted,
    deleted_export_files: deletedFiles,
    settings: getDataDeletionSettings(now)
  };
}

function scheduledDeletionDateForYear(year, settings) {
  const [monthValue, dayValue] = String(settings.month_day || "01-01")
    .split("-")
    .map(Number);
  const [hour, minute] = normalizeClockTime(settings.time, "03:00").split(":").map(Number);
  const month = Math.min(12, Math.max(1, monthValue || 1));
  const maxDay = new Date(year, month, 0).getDate();
  const day = Math.min(maxDay, Math.max(1, dayValue || 1));
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function scheduledDeletionDate(settings) {
  const date = normalizeDeletionDate(
    settings.date,
    deletionDateFromMonthDay(new Date().getFullYear(), settings.month_day)
  );
  const [year, month, day] = date.split("-").map(Number);
  const [hour, minute] = normalizeClockTime(settings.time, "03:00").split(":").map(Number);
  return new Date(year, month - 1, day, hour, minute, 0, 0);
}

function deletionDateFromMonthDay(year, monthDay) {
  return formatDateKey(scheduledDeletionDateForYear(year, { month_day: monthDay, time: "00:00" }));
}

function normalizeDeletionDate(value, fallback) {
  const candidate = String(value || "").trim();
  const fallbackDate = String(fallback || formatDateKey(new Date()));
  const match = candidate.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return fallbackDate;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    return fallbackDate;
  }
  return `${String(year).padStart(4, "0")}-${match[2]}-${match[3]}`;
}

function clearExportFiles() {
  if (!fs.existsSync(exportDirectory)) return 0;
  let deleted = 0;
  for (const entry of fs.readdirSync(exportDirectory)) {
    const filePath = path.join(exportDirectory, entry);
    fs.rmSync(filePath, { recursive: true, force: true });
    deleted += 1;
  }
  fs.mkdirSync(exportDirectory, { recursive: true });
  return deleted;
}

function formatSignInType(value) {
  return value === "sign_up" ? "New sign-up" : "Returning sign-in";
}

function getReportBounds(period, dateValue) {
  const requestedAnchor = parseRequestedReportDate(dateValue);
  const anchor = requestedAnchor || new Date();
  const safePeriod = ["day", "week", "month", "year"].includes(period) ? period : "day";
  const start = new Date(anchor);
  const end = new Date(anchor);
  if (safePeriod === "day") {
    start.setHours(0, 0, 0, 0);
    end.setHours(0, 0, 0, 0);
    end.setDate(end.getDate() + 1);
  }
  if (safePeriod === "week") {
    start.setHours(0, 0, 0, 0);
    start.setDate(start.getDate() - start.getDay());
    end.setTime(start.getTime());
    end.setDate(end.getDate() + 7);
  }
  if (safePeriod === "month") {
    start.setDate(1);
    start.setHours(0, 0, 0, 0);
    end.setTime(start.getTime());
    end.setMonth(end.getMonth() + 1);
  }
  if (safePeriod === "year") {
    start.setMonth(0, 1);
    start.setHours(0, 0, 0, 0);
    end.setTime(start.getTime());
    end.setFullYear(end.getFullYear() + 1);
  }
  const inclusiveEnd = new Date(end.getTime() - 1);
  return {
    period: safePeriod,
    requestedDate: formatDateKey(anchor),
    start,
    end,
    label: formatReportLabel(safePeriod, start, inclusiveEnd)
  };
}

function parseRequestedReportDate(value) {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]), 12, 0, 0, 0);
  if (
    date.getFullYear() !== Number(match[1]) ||
    date.getMonth() !== Number(match[2]) - 1 ||
    date.getDate() !== Number(match[3])
  ) {
    return null;
  }
  return date;
}

function enumerateReportDates(bounds) {
  const dates = [];
  const cursor = new Date(bounds.start);
  while (cursor < bounds.end) {
    dates.push(formatDateKey(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return dates;
}

function formatReportLabel(period, start, inclusiveEnd) {
  if (period === "day") return formatLocalDateOnly(start);
  if (period === "month") {
    return new Intl.DateTimeFormat([], { month: "long", year: "numeric" }).format(start);
  }
  if (period === "year") return String(start.getFullYear());
  return `${formatLocalDateOnly(start)} to ${formatLocalDateOnly(inclusiveEnd)}`;
}

function formatDateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function formatSqliteUtcTimestamp(date) {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

function formatLocalDateOnly(date) {
  return LOCAL_DATE_FORMATTER.format(date);
}

function formatLocalDateTime(date) {
  return LOCAL_DATE_TIME_FORMATTER.format(date);
}

function formatLocalTime(date) {
  return LOCAL_TIME_FORMATTER.format(date);
}

function saveAdminPin(pin) {
  const cleanPin = String(pin || "").trim();
  if (!/^\d{4,12}$/.test(cleanPin)) {
    const error = new Error("Admin PIN must be 4 to 12 numbers.");
    error.status = 400;
    throw error;
  }
  setSettingValue("admin_pin_hash", hashSecret(cleanPin));
}

function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto
    .pbkdf2Sync(String(secret), salt, PIN_HASH_ITERATIONS, 32, "sha256")
    .toString("hex");
  return `pbkdf2$${PIN_HASH_ITERATIONS}$${salt}$${hash}`;
}

function verifySecret(secret, storedHash) {
  const [algorithm, iterations, salt, hash] = String(storedHash || "").split("$");
  if (algorithm !== "pbkdf2" || !iterations || !salt || !hash) return false;
  const candidate = crypto
    .pbkdf2Sync(String(secret), salt, Number(iterations), 32, "sha256")
    .toString("hex");
  const candidateBuffer = Buffer.from(candidate, "hex");
  const hashBuffer = Buffer.from(hash, "hex");
  return (
    candidateBuffer.length === hashBuffer.length &&
    crypto.timingSafeEqual(candidateBuffer, hashBuffer)
  );
}
