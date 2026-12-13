// Поддельный сервер журнала: список тем по датам + тема урока по ID + запись Create*.
import { randomUUID } from 'node:crypto';
import { addDays, todayLocal } from '../src/dates.js';

export const KEY = 'staff|school|grade|subject|';

export const lesson = (day, n = 1, id, g = '') => ({ k: KEY, day, n, id: id === undefined ? randomUUID() : id, g });
export const C = (topic = '', task = '') => ({ topic, task });

export class FakeJournal {
  constructor(lessons, contents = {}) {
    this.lessons = new Map(lessons.map((l) => [l.id, l]));
    this.contents = new Map(lessons.map((l) => [l.id, C()]));
    for (const [id, c] of Object.entries(contents)) this.contents.set(id, c);
    this.saves = [];
    this.redirect = {}; // запись для id попадает в другой урок (старая ошибка сервера)
    this.ignoreWrites = false;
    this.failSave = null;
    this.extraRecords = [];
    this.window = null;
  }
  async topicList() {
    return [...this.lessons.values()].map((l) => ({ lessonDay: l.day + 'T00:00:00', name: this.contents.get(l.id).topic,
      taskName: this.contents.get(l.id).task, groupName: l.g })).concat(this.extraRecords);
  }
  async current(l) { return this.contents.get(l.id) || C(); }
  async save(l, field, value) {
    this.saves.push([l.id, field, value]);
    if (this.failSave) throw this.failSave;
    if (this.ignoreWrites) return;
    const target = this.redirect[l.id] || l.id;
    this.contents.set(target, { ...this.contents.get(target), [field]: value });
  }
  async editWindow(today = todayLocal()) { return this.window || [addDays(today, -15), addDays(today, 1)]; }
  async weekSchedule() {
    return [...this.lessons.values()].map((l) => ({ staffId: 'staff', schoolId: 'school', gradeId: 'grade', subjectId: 'subject',
      subjectGroupId: null, subjectGroupName: l.g || null, gradeName: 'ИТ-21', subjectName: 'Информатика',
      lessonDay: l.day + 'T00:00:00', lesson: l.n, scheduleItemId: l.id }));
  }
}

export function jwt(hours = 2) {
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${enc({ alg: 'none' })}.${enc({ exp: Math.floor(Date.now() / 1000) + hours * 3600 })}.sig`;
}

// ------------------------------------------------------------ оценки
import { parseGrid } from '../src/marks.js';

export const STUDENTS = [
  ['s1', 'Акимов Нуртилек Орозалиевич'], ['s2', 'Акматов Кудайберди Зайнулабидинович'],
  ['s3', 'Ашимов Ырыскелди Шакыпович'], ['s4', 'Жумабекова Калнура Каныбековна'],
  ['s5', 'Курманбаева Сабина Женишбековна'],
];

const ru = (iso) => iso.split('-').reverse().join('.');

/** Добавляет к FakeJournal сетку оценок как у сайта (сырые данные → parseGrid). */
export function withMarks(fake, students = STUDENTS) {
  fake.students = students;
  fake.marks = new Map(); // `${studentId}|${sid}` → [{mark, absent, customMark}]
  fake.markSaves = [];
  fake.markMode = 'upsert'; // 'append' (дубль), 'ignore', 'wrongStudent', 'fail'
  fake.setMark = (st, sid, mark, absent = false) => fake.marks.set(`${st}|${sid}`, [{ mark, absent, customMark: null }]);
  fake.rawGrid = () => ({
    data: fake.students.map(([id, name]) => ({
      objectId: id, studentFullName: name, averageMark: null,
      markDetails: [...fake.lessons.values()].flatMap((l) => (fake.marks.get(`${id}|${l.id}`) || [])
        .map((m) => ({ lessonDay: ru(l.day), ...m, scheduleItemId: l.id }))),
      scheduleItems: [...fake.lessons.values()].map((l) => ({ scheduleItemId: l.id, lessonDay: ru(l.day), lesson: l.n, bell: '13:00-17:20' })),
    })),
  });
  fake.marksGrid = async () => parseGrid(fake.rawGrid());
  fake.saveMarks = async (items) => {
    fake.markSaves.push(items);
    if (fake.markMode === 'fail') throw new Error('500');
    if (fake.markMode === 'ignore') return [];
    for (const it of items) {
      const st = fake.markMode === 'wrongStudent' ? 's1' : it.studentId;
      const k = `${st}|${it.scheduleItemId}`, v = { mark: it.mark, absent: it.absent, customMark: null };
      fake.marks.set(k, fake.markMode === 'append' ? [...(fake.marks.get(k) || []), v] : [v]);
    }
    return items.map((it) => ({ studentId: it.studentId, objectId: 'm-' + it.studentId, mark: it.mark, absent: it.absent }));
  };
  return fake;
}
