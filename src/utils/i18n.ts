import type { Request } from 'express';

/**
 * Localisation of PUBLIC-facing API messages.
 *
 * Messages returned to readers (public submissions, newsletter, public content routes and the shared
 * rate-limit / CSRF / validation / error messages) are written in Hindi in the source. The English
 * website (/en) asks for English by sending the `X-Client-Lang: en` header; the error handler and the
 * rate limiters then translate the message with this dictionary.
 *
 * Staff-only (admin dashboard) messages are written in English in the source and never need this.
 */

export type ClientLang = 'hi' | 'en';

/** Hindi → English, exact text. Keep in sync with the public messages in the source. */
export const PUBLIC_MESSAGES_EN: Readonly<Record<string, string>> = {
  /* ---- Generic (utils/ApiError.ts, middleware/validate.ts) ---- */
  'अमान्य अनुरोध': 'Invalid request',
  'संसाधन नहीं मिला': 'Resource not found',
  'अमान्य URL पैरामीटर': 'Invalid URL parameter',
  'अमान्य क्वेरी': 'Invalid query',
  'कृपया फ़ॉर्म की त्रुटियाँ ठीक करें': 'Please correct the errors in the form',
  'अमान्य ID': 'Invalid ID',

  /* ---- middleware/error.ts ---- */
  'फ़ाइल अपलोड अमान्य है': 'Invalid file upload',
  'डेटा सत्यापन विफल': 'Data validation failed',
  'अमान्य JSON': 'Invalid JSON',
  'अनुरोध बहुत बड़ा है': 'Request is too large',
  'सर्वर त्रुटि। कृपया बाद में पुनः प्रयास करें।': 'Server error. Please try again later.',

  /* ---- middleware/csrf.ts ---- */
  'अनुरोध का स्रोत अमान्य है': 'Invalid request origin',
  'सुरक्षा टोकन अमान्य है। पृष्ठ रीफ़्रेश करके पुनः प्रयास करें।': 'Invalid security token. Refresh the page and try again.',

  /* ---- middleware/rateLimit.ts ---- */
  'बहुत अधिक अनुरोध। कृपया कुछ देर बाद प्रयास करें।': 'Too many requests. Please try again shortly.',
  'बहुत अधिक प्रयास। कृपया एक घंटे बाद खबर भेजें।': 'Too many attempts. Please send your story again in an hour.',
  'बहुत अधिक अनुरोध। कुछ देर बाद प्रयास करें।': 'Too many requests. Try again shortly.',
  'बहुत अधिक प्रयास। कृपया बाद में प्रयास करें।': 'Too many attempts. Please try again later.',

  /* ---- middleware/upload.ts (public submissions) ---- */
  'केवल JPG, PNG, WEBP, GIF या AVIF छवियाँ स्वीकार्य हैं': 'Only JPG, PNG, WEBP, GIF or AVIF images are accepted',
  'एक या अधिक फ़ाइलें मान्य छवि नहीं हैं': 'One or more files are not valid images',

  /* ---- validators/submission.validator.ts ---- */
  'मान्य लिंक दें (https://…)': 'Enter a valid link (https://…)',
  'केवल http/https लिंक': 'Only http/https links are allowed',
  'अधिकतम 5 लिंक': 'At most 5 links',
  'मान्य 10 अंकों का मोबाइल नंबर दें': 'Enter a valid 10-digit mobile number',
  'पूरा नाम लिखें': 'Enter your full name',
  'मान्य ईमेल दें': 'Enter a valid email address',
  'शीर्षक कम से कम 10 अक्षरों का हो': 'The headline must be at least 10 characters long',
  'विवरण कम से कम 50 अक्षरों का हो': 'The description must be at least 50 characters long',
  'अमान्य ट्रैकिंग कोड': 'Invalid tracking code',

  /* ---- services/submission.service.ts (public portal) ---- */
  'कृपया घोषणा व सहमति स्वीकार करें': 'Please accept the declaration and consent',
  'आज के लिए खबर भेजने की सीमा पूरी हो गई। कल पुनः प्रयास करें।': 'You have reached today’s submission limit. Please try again tomorrow.',
  'चयनित श्रेणी मौजूद नहीं है': 'The selected category does not exist',
  'अभी छवि अपलोड उपलब्ध नहीं है। कृपया छवियों के बिना भेजें या बाद में प्रयास करें।':
    'Image upload is currently unavailable. Please submit without images or try again later.',
  'ट्रैकिंग कोड या टोकन गलत है': 'Incorrect tracking code or token',
  'इस खबर में अभी बदलाव नहीं किए जा सकते': 'This story cannot be changed right now',
  'इस खबर को बहुत बार दोबारा भेजा जा चुका है': 'This story has already been resubmitted too many times',
  'मैं पुष्टि करता/करती हूँ कि दी गई जानकारी मेरी जानकारी के अनुसार सही है, मेरे पास छवियाँ साझा करने का अधिकार है, और मैं सहमत हूँ कि संपादकीय टीम इसे जाँचकर संपादित या अस्वीकार कर सकती है।':
    'I confirm that the information provided is correct to the best of my knowledge, that I have the right to share the images, and I agree that the editorial team may verify, edit or reject it.',

  /* ---- Newsletter (validators/insights.validator.ts, services/newsletter.service.ts) ---- */
  'मान्य ईमेल दर्ज करें': 'Enter a valid email address',
  'कृपया ईमेल पाने की सहमति दें': 'Please consent to receiving emails',
  'पुष्टि ईमेल नहीं भेजा जा सका। कृपया कुछ देर बाद प्रयास करें।': 'The confirmation email could not be sent. Please try again shortly.',
  'पुष्टि लिंक अमान्य है या उसकी समय-सीमा समाप्त हो गई है। कृपया फिर से सदस्यता लें।':
    'The confirmation link is invalid or has expired. Please subscribe again.',
  'सदस्यता समाप्त करने का लिंक अमान्य है': 'The unsubscribe link is invalid',
  'मैं ईमेल पर न्यूज़लेटर पाने के लिए सहमत हूँ। मैं किसी भी ईमेल में दिए लिंक से कभी भी सदस्यता समाप्त कर सकता/सकती हूँ।':
    'I agree to receive the newsletter by email. I can unsubscribe at any time using the link in any email.',

  /* ---- Public content routes (articles, categories, tags, authors) ---- */
  'समाचार नहीं मिला': 'Article not found',
  'श्रेणी नहीं मिली': 'Category not found',
  'टैग नहीं मिला': 'Tag not found',
  'लेखक नहीं मिला': 'Author not found',
  'तारीख YYYY-MM-DD प्रारूप में दें': 'Enter the date in YYYY-MM-DD format',
};

/** Messages that contain a variable part (middleware/error.ts). Tried only when the exact lookup fails. */
const PATTERNS: Array<[RegExp, (...groups: string[]) => string]> = [
  [/^मार्ग नहीं मिला: (.*)$/s, (route) => `Route not found: ${route}`],
  [/^फ़ाइल बहुत बड़ी है \(अधिकतम (.+)\)$/, (max) => `File is too large (max ${max})`],
  [/^अमान्य मान: (.*)$/s, (path) => `Invalid value: ${path}`],
  [/^यह (.*) पहले से मौजूद है$/s, (fields) => `This ${fields === 'मान' ? 'value' : fields} already exists`],
];

/** Translates a public Hindi message. Unknown messages (already English, user text, …) are returned unchanged. */
export function localizeMessage(message: string, lang: ClientLang): string {
  if (lang !== 'en' || typeof message !== 'string') return message;
  const exact = PUBLIC_MESSAGES_EN[message];
  if (exact) return exact;
  for (const [rx, build] of PATTERNS) {
    const m = rx.exec(message);
    if (m) return build(...m.slice(1));
  }
  return message;
}

/** Session cookie name (kept literal here to avoid importing the auth middleware into utils). */
const STAFF_SESSION_COOKIE = 'kl_session';

/**
 * Language of the messages for this request.
 * - `X-Client-Lang: en` / `hi` is always honoured (the public website sends it).
 * - Without the header, staff requests (signed-in dashboard session, or the /api/auth endpoints) get
 *   English, because the admin dashboard is English-only; anonymous readers get Hindi, the default of
 *   the public website.
 */
export function requestLang(req: Request): ClientLang {
  const header = String(req.get('x-client-lang') || '').trim().toLowerCase();
  if (header === 'en' || header.startsWith('en-')) return 'en';
  if (header === 'hi' || header.startsWith('hi-')) return 'hi';
  if (req.user || req.cookies?.[STAFF_SESSION_COOKIE]) return 'en';
  // Sign-in/session endpoints are used only by the dashboard (no session cookie yet on the login form).
  if (/^\/api\/auth(\/|$|\?)/.test(req.originalUrl || '')) return 'en';
  return 'hi';
}
