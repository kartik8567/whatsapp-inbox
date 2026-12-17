// Synthetic demo data shared by the seed script and the mock WhatsApp service. Every name is invented and every
// phone number comes from a range reserved for fiction: UK 07700 900xxx (Ofcom) and US 555-01xx.
import { deflateSync } from 'node:zlib';

export const BUSINESS = { waId: '447700900100', display: '+44 7700 900100', phoneNumberId: '100000000000001', wabaId: '200000000000001', appId: '300000000000001' };

// Deterministic pseudo-random numbers, so every fresh `docker compose up` shows the same demo.
export function rng(seed = 42) {
  let s = seed >>> 0;
  const next = () => { s = (s + 0x6d2b79f5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return {
    next,
    int: (a, b) => a + Math.floor(next() * (b - a + 1)),
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    chance: (p) => next() < p,
    shuffle: (arr) => { const a = arr.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; },
  };
}

const FIRST = ['Olivia', 'Amelia', 'Isla', 'Ava', 'Mia', 'Freya', 'Lily', 'Grace', 'Sophie', 'Ella', 'Chloe', 'Evie', 'Ruby', 'Hannah', 'Zara',
  'Aisha', 'Maya', 'Leah', 'Nadia', 'Erin', 'Holly', 'Imogen', 'Megan', 'Tara', 'Yasmin', 'Oliver', 'George', 'Noah', 'Arthur', 'Leo',
  'Harry', 'Oscar', 'Jack', 'Theo', 'Finley', 'Ethan', 'Callum', 'Rhys', 'Owen', 'Kieran', 'Samir', 'Daniel', 'Marcus', 'Adam', 'Ryan',
  'Kwame', 'Tomasz', 'Luca', 'Mateo', 'Ibrahim', 'Rohan', 'Dev', 'Kofi', 'Ewan', 'Fraser'];
const LAST = ['Smith', 'Jones', 'Taylor', 'Brown', 'Williams', 'Wilson', 'Evans', 'Thomas', 'Roberts', 'Walker', 'Wright', 'Robinson',
  'Thompson', 'White', 'Hughes', 'Edwards', 'Green', 'Hall', 'Wood', 'Harris', 'Clarke', 'Patel', 'Khan', 'Ali', 'Murphy', 'Kelly',
  'Campbell', 'Stewart', 'Morgan', 'Price', 'Bennett', 'Okafor', 'Mensah', 'Nowak', 'Rossi', 'Fernandes', 'Shah', 'Begum', 'Reid', 'Fraser'];
const CITIES = ['London', 'Manchester', 'Birmingham', 'Leeds', 'Glasgow', 'Bristol', 'Liverpool', 'Sheffield', 'Edinburgh', 'Cardiff', 'Leicester',
  'Nottingham', 'Newcastle', 'Brighton', 'Reading', 'Cambridge', 'Oxford', 'Belfast', 'Southampton', 'Coventry'];
export const COURSES = ['Data Analytics Bootcamp', 'Python for Data Science', 'SQL Foundations', 'Machine Learning Essentials', 'Power BI and Excel', 'Cloud Data Engineering'];
const SEGMENTS = ['Webinar sign-up', 'Course page enquiry', 'Brochure download', 'Open day visitor', 'Referral', 'Ad lead form'];
const JOBS = ['retail manager', 'teacher', 'accountant', 'nurse', 'graduate', 'marketing executive', 'admin officer', 'engineer', 'career changer', 'student'];

/** ~150 people with UK fictional numbers, plus a few US ones (which exercise the "+1 is not sent marketing" rule). */
export function personas(seed = 7) {
  const r = rng(seed);
  const out = [];
  const used = new Set();
  for (let i = 0; i < 150; i++) {
    let first, last, key;
    do { first = r.pick(FIRST); last = r.pick(LAST); key = `${first} ${last}`; } while (used.has(key));
    used.add(key);
    const us = i % 25 === 24;
    const waId = us ? `1212555${String(100 + Math.floor(i / 25)).padStart(4, '0')}` : `447700900${String(200 + i).padStart(3, '0')}`;
    const course = r.pick(COURSES);
    out.push({
      waId, name: `${first} ${last}`, first, city: us ? r.pick(['New York', 'Chicago', 'Austin', 'Seattle']) : r.pick(CITIES), course,
      segment: r.pick(SEGMENTS), job: r.pick(JOBS), priority: r.pick(['P1', 'P2', 'P2', 'P3']),
    });
  }
  return out;
}
export const whoLine = (p) => `${p.segment} · ${p.course} · ${p.job}, ${p.city}`;

const quickReplies = (...titles) => ({ type: 'BUTTONS', buttons: titles.map((text) => ({ type: 'QUICK_REPLY', text })) });
export const TEMPLATES = [
  { name: 'bp_course_intro', category: 'MARKETING', components: [
    { type: 'HEADER', format: 'IMAGE', example: { header_handle: ['demo'] } },
    { type: 'BODY', text: 'Hi {{1}}! 👋 Our *Data Analytics Bootcamp* starts on 1 February: live online classes, weekend-friendly, with a portfolio project every month. Want the full course guide?', example: { body_text: [['Olivia']] } },
    { type: 'FOOTER', text: 'Brightpath Academy' }, quickReplies('Send me the guide', 'Not now')] },
  { name: 'bp_open_evening_invite', category: 'MARKETING', components: [
    { type: 'BODY', text: "Hi {{1}}, you're invited to our free *Data Careers Open Evening* on Thu 14 Jan at 6:30 PM UK time. Meet the tutors, see a live class and ask anything.", example: { body_text: [['Olivia']] } },
    { type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Remind me' }, { type: 'URL', text: 'Save my seat', url: 'https://brightpath.example/open-evening' }] }] },
  { name: 'bp_rewarm_cold_leads', category: 'MARKETING', components: [
    { type: 'BODY', text: 'Hi {{1}}, you asked us about {{2}} a while ago. Our next cohort starts soon and early places are still open. Shall an advisor give you a quick call?', example: { body_text: [['Olivia', 'SQL Foundations']] } },
    quickReplies('Yes, call me', 'Stop updates')] },
  { name: 'bp_application_followup', category: 'MARKETING', components: [
    { type: 'BODY', text: 'Hi {{1}}, you started an application for {{2}}. Need a hand finishing it? It takes about five minutes.', example: { body_text: [['Olivia', 'Data Analytics Bootcamp']] } },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Finish application', url: 'https://brightpath.example/apply/{{1}}', example: ['abc123'] }] }] },
  { name: 'bp_welcome_cohort', category: 'UTILITY', components: [
    { type: 'BODY', text: 'Welcome to Brightpath, {{1}}! 🎉 Your first live class is on {{2}}. Reply here any time if you need help.', example: { body_text: [['Olivia', 'Mon 4 Jan, 7 PM']] } }] },
  { name: 'bp_payment_received', category: 'UTILITY', components: [
    { type: 'BODY', text: "Hi {{1}}, we've received your payment for {{2}}. Your login details arrive by email within the hour.", example: { body_text: [['Olivia', 'SQL Foundations']] } }] },
  { name: 'bp_open_evening_reminder', category: 'UTILITY', components: [
    { type: 'BODY', text: 'Hi {{1}}, the Data Careers Open Evening starts in 1 hour. Tap below to join from your phone or laptop.', example: { body_text: [['Olivia']] } },
    { type: 'BUTTONS', buttons: [{ type: 'URL', text: 'Join', url: 'https://brightpath.example/open-evening/join' }] }] },
];

// What leads write. The simulator in the mock service draws from the same pools.
export const OPENERS = [
  'Hi, is the data analytics course online or in person?', 'Do I need any coding experience to start?', 'Can I do this alongside a full-time job?',
  'When does the next cohort start?', 'Hello! I saw your ad about the bootcamp, can you tell me more?', 'Is there a weekend batch?',
  'What tools will I learn? Excel, SQL, Python?', 'Do you help with job applications after the course?', 'Is there a certificate at the end?',
  'Can I pay in instalments?', 'How many hours a week does it take?', 'Hi, I filled in the form on your website last night.',
  "I'm a teacher looking to move into data. Is this course right for me?", 'Are the classes recorded in case I miss one?',
  'Hey, what is the difference between the bootcamp and the SQL course?', 'Good morning, is there an entry test?',
];
export const FOLLOWUPS = ['Thanks, that helps 🙏', 'Great, can you call me after 6 PM?', "Okay, I'll look at the course page tonight.", 'Sounds good. What are the next steps?',
  'Perfect, thank you!', "Can you send me the brochure?", 'I might join the February cohort.', 'Does the price include the certificate?',
  'Got it 👍', "I'll talk to my manager about the time off and come back to you.", 'Which days are the live classes?', 'Brilliant, thanks for the quick reply!'];
export const AGENT_REPLIES = [
  "Hi {first}! It's fully online, with live evening classes and recordings of every session. 😊",
  'No coding needed to start, {first}. The first month covers Excel and SQL from zero.',
  'Yes! Most of our learners work full time. Classes are two evenings a week plus one Saturday morning.',
  'The next cohort starts on 1 February. Would you like me to hold a place while you decide?',
  'You can find the full fee and the instalment options here: https://brightpath.example/courses. Happy to walk you through them on a call.',
  'Every session is recorded and stays in your portal for a year.',
  'We do! Our careers team helps with your CV, LinkedIn and mock interviews after month two.',
  "Great question. I'll call you this evening to explain. What time suits you?",
];
export const CAPTIONS = ["Here's my CV", 'Screenshot of the error I get on the form', 'My certificate from the Excel course', 'Transcript'];
export const PLACES = [{ name: 'Brightpath study hub', address: 'Manchester' }, { name: 'Home', address: 'Leeds' }, { name: 'Office', address: 'Bristol' }];

/** Tiny valid PNG (a coloured square with a darker border), made without any image library. */
export function makePng(size = 96, [r, g, b] = [15, 122, 92]) {
  const raw = Buffer.alloc((size * 3 + 1) * size);
  for (let y = 0; y < size; y++) {
    raw[y * (size * 3 + 1)] = 0;
    for (let x = 0; x < size; x++) {
      const edge = x < 4 || y < 4 || x >= size - 4 || y >= size - 4;
      const o = y * (size * 3 + 1) + 1 + x * 3;
      raw[o] = edge ? r >> 1 : r; raw[o + 1] = edge ? g >> 1 : g; raw[o + 2] = edge ? b >> 1 : b;
    }
  }
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const x of buf) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4); c.writeUInt32BE(crc(body));
    return Buffer.concat([len, body, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4); ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Minimal one-page PDF with a line of text. */
export function makePdf(text = 'Demo document') {
  const safe = text.replace(/[()\\]/g, '');
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 420 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    null,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  const stream = `BT /F1 18 Tf 30 100 Td (${safe}) Tj ET`;
  objs[3] = `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`;
  let pdf = '%PDF-1.4\n';
  const offs = [];
  objs.forEach((o, i) => { offs.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'latin1');
}
