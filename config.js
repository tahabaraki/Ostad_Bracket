/**
 * تنظیمات پروژه «مسابقه محبوبیت اساتید برق امیرکبیر»
 *
 * برای فعال‌سازی دیتاست و لیدربورد مشترک آنلاین (رایگان با Google Sheets):
 *   1. فایل backend/google_apps_script.gs رو توی Google Apps Script دیپلوی کن.
 *   2. لینک Web App (که به /exec ختم میشه) رو زیر توی API_URL بذار.
 *
 * تا وقتی API_URL خالی باشه:
 *   - اگه داخل Claude Artifacts باز بشه از window.storage استفاده می‌کنه.
 *   - در مرورگر عادی توی localStorage ذخیره می‌کنه و دکمه دانلود دیتاست (JSON و CSV) همیشه فعاله.
 */
window.APP_CONFIG = {
  API_URL: "https://script.google.com/macros/s/AKfycbytnU_wiXp75FupGvjJfOE7TyyO7RZD-LcQy4o9NhcMVD3FJF6j565yY7M4btpl_rw/exec",

  // جملات طنزآمیز هنگام حذف شدن هر استاد
  ELIMINATION_QUIPS: [
    "حذف اضطراری شد!",
    "رفت برای ترم بعد...",
    "با ۹.۷۵ از دور خارج شد!",
    "از براکت خط خورد!",
    "این ترم ارائه نشد!",
    "کلاس کنسل شد؛ حذف!",
    "تداخل امتحانی خورد!",
    "نمره ارفاقی نرسید!",
    "پروژه تحویل داده نشد!",
    "از جدول پرید بیرون!",
  ],
};
