// Публичный API пакета: Express (createApp / createRouter) и сами модули для своих сценариев.
export { createApp, createRouter, PUBLIC_DIR } from './router.js';
export { Session, tokenExpiry, extractToken } from './auth.js';
export { HttpClient, ApiError, AuthRequired, NetworkError } from './http.js';
export { JournalApi, lessonBody } from './journal.js';
export { buildCatalog, loadYear, weeksPlan, educationYearStart, storedRow } from './schedule.js';
export * as excel from './excel.js';
export { autoOffset, buildPlan, changedFields, compare, evaluate, inWindow } from './mapping.js';
export { loadState, snapshot, dayConsistent } from './journalState.js';
export { writeLesson, processLesson, runBatch, RowConflict, UnsafeWrite } from './filler.js';
export { Status, STATUS_TAG, isWritable } from './models.js';
export { todayLocal } from './dates.js';
export * as config from './config.js';
export { autoMarks, loadRange, roundMark, spreadSlots, pickSlots, writeMarks, planMarks, parseGrid, parseMarkInput, matchPasted, markItem, markText, MarkStatus } from './marks.js';
export { Pl3Client, lessonPresence, matchStudents, skudCells } from './skud.js';
export * as ktp from './ktp.js';
export { semesterOf, suggestMark, writeSemester, planSemester, SemStatus } from './semester.js';

export * from './zavuch.js';
export { summaryDocx, tableXml } from './summaryDocx.js';
