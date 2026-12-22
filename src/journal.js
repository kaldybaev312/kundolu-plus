// Эндпоинты журнала: расписание, период редактирования, темы и ДЗ.
import { LESSON_TIME_SUFFIX } from './config.js';
import { addDays, todayLocal } from './dates.js';
import { ApiError } from './http.js';
import { content, parseKey } from './models.js';
import { gridBody, parseGrid } from './marks.js';
import { normStudents } from './semester.js';
import { normGrades, normGrid, normStatement, normSubjects } from './zavuch.js';

export const lessonDayStamp = (day) => day + LESSON_TIME_SUFFIX;

export function lessonBody(lesson, name = '') {
  if (!lesson.id) throw new ApiError('У урока нет ID — запись невозможна');
  const key = parseKey(lesson.k);
  return {
    objectId: null, gradeId: key.gradeId, schoolId: key.schoolId, scheduleItemId: lesson.id,
    lessonDay: lessonDayStamp(lesson.day), name, concurrencyToken: 0,
  };
}

export class JournalApi {
  /** @param {import('./http.js').HttpClient} http */
  constructor(http, { log } = {}) {
    this.http = http;
    this.log = log; // необязательно: (event, data) => void — для отладки
  }

  async _call(action, body) {
    this.log?.('request', { action, body });
    const result = await this.http.call('/journal/' + action, body);
    this.log?.('response', { action, result });
    return result;
  }

  /** Все уроки недели, в которую входит day (фильтр 'selectedDate' официального клиента). */
  async weekSchedule(day) {
    const body = { take: 1000, skip: 0, sort: [{ selector: 'staffName', desc: false }] };
    if (day) body.filter = ['selectedDate', '=', day];
    const result = await this._call('GetStaffJournalScheduleWeekly', body);
    const staffList = result && !Array.isArray(result) && typeof result === 'object' ? result.data ?? [] : result;
    if (!Array.isArray(staffList)) throw new ApiError('Неизвестный формат расписания');
    const rows = [];
    for (const staff of staffList) {
      const details = staff && typeof staff === 'object' ? staff.scheduleDetails : null;
      if (!details || typeof details !== 'object') continue;
      for (const slots of Object.values(details)) {
        for (const slot of Array.isArray(slots) ? slots : []) if (slot && typeof slot === 'object') rows.push(slot);
      }
    }
    return rows;
  }

  /** [с, по] — даты, в которые сайт разрешает менять темы. */
  async editWindow(today = todayLocal()) {
    const r = await this._call('GetLessonEditWindows', {});
    const back = r?.backwardTopicTaskDays, forward = r?.forwardTopicTaskDays;
    if (!Number.isInteger(back) || !Number.isInteger(forward) || Math.min(back, forward) < 0) {
      throw new ApiError('Некорректный период редактирования; запись запрещена');
    }
    return [addDays(today, -back), addDays(today, forward)];
  }

  /** Все записи журнала предмета по датам (без ID уроков). */
  async topicList(lesson) {
    const result = await this._call('GetTopicsByScheduleJournal', lessonBody(lesson));
    if (!Array.isArray(result)) throw new ApiError('Неизвестный формат списка тем');
    return result.filter((r) => r && typeof r === 'object' && 'lessonDay' in r && 'name' in r && 'taskName' in r);
  }

  /** Тема и ДЗ одного урока по точному scheduleItemId. */
  async current(lesson) {
    const r = await this._call('GetCurrentTopicAndTaskJournal', lessonBody(lesson));
    if (!r || typeof r !== 'object' || !('topicName' in r) || !('taskName' in r)) throw new ApiError('Неизвестный формат темы урока');
    return content(r.topicName, r.taskName);
  }

  /** field: 'topic' | 'task'. Create* и создают, и заменяют. */
  async save(lesson, field, value) {
    const action = { topic: 'CreateTopicItemJournal', task: 'CreateTaskItemJournal' }[field];
    if (!action) throw new TypeError('field должен быть topic или task');
    const body = lessonBody(lesson, value);
    Object.assign(body, { creationDate: body.lessonDay, lastUpdate: body.lessonDay });
    await this._call(action, body);
  }

  // -- оценки ---------------------------------------------------------------
  /** Ученики, их оценки и уроки рядом с выбранным (сетка журнала). */
  async marksGrid(lesson) {
    return parseGrid(await this._call('GetJournalStudentsDataGridListPaged', gridBody(lesson)));
  }

  /** items — из marks.markItem(). Возвращает то, что ответил сайт. */
  async saveMarks(items) {
    const result = await this._call('NewMarkItemsJournal', { Items: items });
    if (!Array.isArray(result)) throw new ApiError('Неизвестный ответ на запись оценок');
    return result;
  }

  // -- семестровые оценки ----------------------------------------------------
  async _uni(action, body) {
    this.log?.('request', { action, body });
    const result = await this.http.call('/unilesson/' + action, body);
    this.log?.('response', { action, result });
    return result;
  }

  /** Мои группы и предметы для семестровых оценок. */
  // ---- аккаунт завуча: все группы и все оценки (только чтение)
  async zavuchGrades(educationYear) {
    const all = [];
    for (let skip = 0; skip < 2000; skip += 100) {
      const r = await this._uni(`getZavuchGradeList?educationYear=${educationYear}`, { searchOperation: 'contains', searchValue: null, skip, take: 100, userData: {} });
      const page = normGrades(r);
      all.push(...page);
      const total = Number(r?.totalCount ?? r?.total);
      if (page.length < 100 || (total && all.length >= total)) break;
    }
    return all;
  }

  async groupSubjects(gradeId, educationYear) {
    return normSubjects(await this._uni('getUniSchoolJournalSubjectList', { gradeId, semester: 0, educationYear }));
  }

  async groupGrid(gradeId, subjectId, semester, educationYear) {
    return normGrid(await this._uni('getUniSchoolJournalMarkGridSections', { gradeId, subjectId, semester, educationYear }));
  }

  async groupStatement(gradeId, educationYear) {
    return normStatement(await this._uni('getUniSummaryMarkStatement', { gradeId, educationYear }));
  }

  async semesterList({ semester, educationYear }) {
    const r = await this._uni('getMyGradeSemesterMarkList', { semester, educationYear });
    if (!r || !Array.isArray(r.items)) throw new ApiError('Неизвестный формат списка семестровых оценок');
    return { items: r.items, canGive: r.canGiveSemesterMark !== false, message: r.message || null };
  }

  async semesterStudents({ gradeId, subjectId, semester, educationYear }) {
    return normStudents(await this._uni('getSemesterMarkStudentList', { gradeId, subjectId, semester, educationYear }));
  }

  async saveSemester(items) {
    const r = await this._uni('newSemesterMarkItems', { items });
    if (r && typeof r === 'object' && Number(r.failCount) > 0) {
      const errs = Array.isArray(r.errors) ? r.errors.map((e) => (typeof e === 'string' ? e : e?.message || '')).filter(Boolean) : [];
      throw new ApiError(`Сайт не принял ${r.failCount} оценок` + (errs.length ? ': ' + errs.join('; ') : ''));
    }
    return r;
  }
}
