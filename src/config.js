// Константы, общие для всего приложения.
export const APP_NAME = 'Э-Күндөлүк — темы и ДЗ';
export const APP_VERSION = '16.0';

export const SITE = 'https://kundoluk.edu.gov.kg';
export const API = SITE + '/api';
export const HTTP_TIMEOUT_MS = 30_000;

// Сайт работает по времени Кыргызстана; дата урока отправляется как местный полдень (06:00 UTC).
export const LOCAL_OFFSET_HOURS = 6;
export const LESSON_TIME_SUFFIX = 'T06:00:00.000Z';

// Учебный год: 1 сентября .. 15 августа (как на сайте).
export const EDU_YEAR_START = '09-01';
export const EDU_YEAR_SWITCH = '08-15';

// Недели новее этого срока перекачиваются при каждом обновлении.
export const SCHEDULE_REFRESH_DAYS = 21;
// Сколько недель после текущей тоже загружать (будущие уроки для предпросмотра).
export const SCHEDULE_WEEKS_AHEAD = 1;

// Продлевать сессию, если токен истекает раньше этого срока.
export const TOKEN_REFRESH_MARGIN_MS = 30 * 60 * 1000;

export const MAX_EXCEL_BYTES = 8 * 1024 * 1024;
