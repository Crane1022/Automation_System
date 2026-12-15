/**
 * Workflow templates: ready-made workflows people copy and adjust.
 *
 * Built-in templates live here (in code, reviewed like any other change). Teams can also
 * save their own workflows as templates (stored in Firestore `workflowTemplates`).
 * Templates never contain connections or secrets: nodes that need a connection have
 * `credentialId: null`, and the user picks one after creating the workflow.
 */
import type { WorkflowDefinition, WorkflowNode } from './workflow.js';
import type { NodeDescriptor } from './nodes.js';
import { credentialFields } from './nodes.js';

export const TEMPLATE_CATEGORIES = ['Widebed PMS', 'Guests', 'Bookings', 'Tenants & owners', 'Team', 'Email', 'AI', 'Custom'] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export interface WorkflowTemplate {
  templateId: string;
  name: string;
  /** One or two sentences: what it does, in plain words. */
  description: string;
  category: TemplateCategory;
  /** What has to exist before it works, e.g. "A Google Sheet with the columns …". */
  needs: string[];
  /** What to do after creating the workflow. */
  setup: string[];
  definition: WorkflowDefinition;
  builtIn: boolean;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
}

/* ------------------------------------------------------------------ helpers */

let x = 0;
const n = (id: string, type: string, name: string, config: Record<string, unknown>, needsConnection = false): WorkflowNode => {
  const node: WorkflowNode = { id, type, name, position: { x: (x++ % 10) * 320, y: 0 }, config };
  if (needsConnection) node.credentialId = null;
  return node;
};
const chain = (...nodes: WorkflowNode[]): WorkflowDefinition => {
  nodes.forEach((node, i) => (node.position = { x: i * 320, y: 0 }));
  return {
    schemaVersion: 1,
    nodes,
    connections: nodes.slice(1).map((t, i) => ({ id: `c${i + 1}`, source: nodes[i]!.id, sourceHandle: 'main', target: t.id, targetHandle: 'main' })),
    settings: {},
  };
};
const SHEET = { spreadsheet: '', sheet: '', headerRow: 1 };
const GOOGLE = 'Connect a Google account on the Credentials page (it sends the emails and opens the sheet).';
const SHARE = 'Share the Google Sheet with that Google account (Editor if the workflow adds or changes rows).';
const PASTE = 'Paste the link of your Google Sheet into every Google Sheets step.';
const CONNECT = 'Click each step with a warning and choose the Google account under “Credentials”.';
const GO = 'Click “Test run” to try it, then “Publish” and switch it to Active.';
const PMS_NEED = 'A Firebase project connection to Widebed PMS (widebed-pmsdashboard), read-only, allowing the collection used here.';
const PMS_CONNECT = 'Click each step with a warning and choose the PMS connection (Firebase steps) and the Google account (email step).';
const pmsRead = (id: string, name: string, collection: string, where: { field: string; op: string; value: unknown }[], limit = 200) =>
  n(id, 'data.firebaseRead', name, { mode: 'query', collection, where, orderBy: '', direction: 'asc', limit }, true);
const AI_NEED = 'Connect an AI service (OpenAI, Claude or Gemini) on the Credentials page. AI is paid per use.';
const T = '2026-11-14T00:00:00.000Z';
const builtIn = (t: Omit<WorkflowTemplate, 'builtIn' | 'createdBy' | 'createdByName' | 'createdAt'>): WorkflowTemplate => ({ ...t, builtIn: true, createdBy: null, createdByName: 'Widebed', createdAt: T });

/* ------------------------------------------- website chat: owner leads (1 Dec 2026) */

// An owner who wants Widebed to manage their unit taps “Yes, please contact me”; the bot then ends its reply with
// [[lead: Property: …; State: …; Unit type: …; Rental: …; Best time: …; Note: …]]. The workflow saves it in
// PMS websiteOwnerLeads (PMS Owner Leads shows it as New, source Website chat) and strips the tag from the reply.
// Formulas have no regex, so the tag is read with split(). Exported for the tests and the workflow export script.
export const LEAD_TAG = '[[lead';
// 1 Dec 2026 (2): the call-back form no longer depends on the AI following its instructions. The question sorter has an
// “Owner Lead” category; when the AI's answer to an owner has no form, “Send the answer” adds it. A form answer that
// starts with “Contact me?: Yes” is saved as a lead even if the AI forgets the lead line (the form's boxes win).
export const OWNER_CATEGORY = 'Owner Lead';
export const FORM_MARK = 'Contact me?:';
export const FORM_YES = 'Contact me?: Yes';
export const CONTACT_FORM = '[[ask: Contact me? (choice: Yes, please contact me/No, thanks); Property name; State (e.g. Selangor); Unit type (choice: Studio/1 bedroom/2 bedroom/3 bedroom/4+ bedroom); Rental you prefer (choice: Short-term/Mid-term/Long-term, optional); Best time to call (optional)]]';
const chatBody = "$('Chat message').item.json.body";
const chatMsg = `(${chatBody}.message || '')`;
const leadField = (label: string) => `($json.lead.split('${label}:')[1] || '').split(';')[0].trim().slice(0, 300)`;
// The call-back form's answers (“Property name: Skyline Embassy” one per line), or '' when the message is not one
const formText = `(${chatMsg}.includes('${FORM_MARK}') ? ${chatMsg} : '')`;
const fromForm = (label: string) => `(${formText}.split('${label}:')[1] || '').split('\\n')[0].split(';').join(',').trim()`;
const aiLead = `(($json.output || '').split('${LEAD_TAG}')[1] || '').split(']]')[0]`;
const fromAi = (label: string) => `(${aiLead}.split('${label}:')[1] || '').split(';')[0].trim()`;
const both = (form: string, ai: string) => `(${fromForm(form)} || ${fromAi(ai)})`;
/** “Read the lead”: one lead line from the form's boxes, else from the AI's [[lead: …]] line. */
export const READ_LEAD = `{{ 'Property: ' + ${both('Property name', 'Property')} + '; State: ' + ${both('State', 'State')} + '; Unit type: ' + ${both('Unit type', 'Unit type')} + '; Rental: ' + ${both('Rental you prefer', 'Rental')} + '; Best time: ' + ${both('Best time to call', 'Best time')} + '; Note: ' + (${fromAi('Note')} || 'Asked for a call back in the website chat.') }}`;
export const OWNER_LEAD_INSTRUCTIONS = [
  '[OWNERS WHO WANT US TO MANAGE THEIR UNIT]',
  'These rules come before the rules above. An owner does not need a booking, verification or a unit number.',
  `If the person owns a unit (or speaks for the owner) and wants Widebed to manage it, rent it out or work with us (Type of question is ${OWNER_CATEGORY}), they are a possible owner. Search “Property Units” for the property they name. If we do not manage it, say so kindly; never promise prices or rental income.`,
  'Ask once whether they would like our team to contact them, and end that reply with this form, leaving out any box the person already answered:',
  CONTACT_FORM,
  `If they choose Yes (their message starts with “${FORM_YES}”): thank them by name and say our team will contact them at their phone number (Guest phone above) as soon as possible. Then end the reply with this one line, filled in from the conversation (leave a value empty when you do not know it):`,
  '[[lead: Property: <property name>; State: <state>; Unit type: <unit type>; Rental: <rental>; Best time: <best time to call>; Note: <one short sentence on what they want>]]',
  'Write the lead line only after they chose Yes, and only once per conversation. It is removed before the person sees your reply, so never mention it. If they choose No, say that is fine and keep helping.',
  'A guest who only wants to stay somewhere is not an owner: never offer them this form.',
  '',
  '[CONTACT NUMBERS]',
  'Give a phone or WhatsApp number only when you found it in “Customer Service Team” for that property, copied exactly. If there is no number for it there, say you do not have a contact number for that property and give none. Never make up or guess a phone number, email address or name.',
  'Guest phone and Guest email are the person\'s own details: never give them as a Widebed number or address.',
  '',
  '[WHAT YOU CAN DO]',
  'You can only reply in this chat and search the lists. You cannot send messages, call, email or alert anyone. Never say that you have contacted, alerted, informed or dispatched anyone. In an emergency (fire, flood, injury, break-in) first tell them to call **999**.',
].join('\n');
export const OWNER_LEAD_LOOKUPS = [
  { name: 'Property Units', spreadsheet: '', sheet: 'Property Units', description: 'Every property and unit Widebed manages. Search it to check whether we manage a property the person names.' },
  { name: 'Customer Service Team', spreadsheet: '', sheet: 'Customer Service Team', description: 'The contact person and phone number for each property. The only place phone numbers may come from.' },
];
const answer = "$('Answer the question').item.json.output";
const category = "$('Sort the question').item.json.category";
/** The tab “Best list for this question” searches: the category's tab (Owner Lead → Property Units, Other → FAQ). */
export const BEST_LIST_SHEET = `{{ ${category} === '${OWNER_CATEGORY}' ? 'Property Units' : ${category} === 'Other' ? 'FAQ' : ${category} }}`;
/**
 * The answer without the lead line (and a fallback if the bot wrote nothing else). An owner whose answer has no form,
 * no lead line and who did not just answer the form gets the call-back form added, so the question is always asked.
 */
export const REPLY_WITHOUT_LEAD = `{{ (${answer}.split('${LEAD_TAG}')[0].trim()`
  + ` + (${category} === '${OWNER_CATEGORY}' && !${answer}.includes('[[') && !${chatMsg}.includes('${FORM_MARK}')`
  + ` ? (${answer}.toLowerCase().includes('contact you') ? '' : '\\n\\n**Would you like our team to contact you?**') + '\\n${CONTACT_FORM}' : ''))`
  + ` || (${chatMsg}.includes('${FORM_YES}') ? 'Thank you, ' + ${chatBody}.profile.name + '! Our team will contact you as soon as possible.' : 'Thank you! Our team will contact you as soon as possible.') }}`;
/** New steps between “Answer the question” and “Send the answer”. */
export function ownerLeadNodes(): WorkflowNode[] {
  return [
    { ...n('g16', 'logic.if', 'Wants a call back?', { conditions: [{ left: '{{ $json.output }}', operator: 'contains', right: LEAD_TAG }, { left: `{{ ${chatMsg} }}`, operator: 'contains', right: FORM_YES }], combine: 'or' }), position: { x: 2240, y: 280 } },
    { ...n('g17', 'data.editFields', 'Read the lead', { fields: [{ key: 'lead', value: READ_LEAD }], keepOthers: true, rename: [], remove: '' }), position: { x: 2560, y: 120 } },
    {
      ...n('g18', 'data.firebaseUpdate', 'Save website lead', {
        collection: 'websiteOwnerLeads',
        // One lead per chat: a second “yes” in the same chat updates it instead of adding another.
        docId: `{{ ${chatBody}.sessionId.split('/').join('_').slice(0, 120) }}`,
        mode: 'merge',
        data: [
          '{{ ({',
          `  ownerName: ${chatBody}.profile.name,`,
          // 1 Dec 2026: phone and email on the lead itself too (also kept in private/main as before).
          `  ownerPhone: ${chatBody}.profile.phone || '',`,
          `  ownerEmail: ${chatBody}.profile.email || '',`,
          `  property: ${leadField('Property')},`,
          `  state: ${leadField('State')},`,
          `  unitType: ${leadField('Unit type')},`,
          `  rentType: ${leadField('Rental')},`,
          `  bestTime: ${leadField('Best time')},`,
          `  note: ${leadField('Note')},`,
          "  source: 'Website chat',",
          "  status: 'new',",
          `  sessionId: ${chatBody}.sessionId,`,
          `  page: ${chatBody}.page || '',`,
          '  createdAt: $now.toISO()',
          '}) }}',
        ].join('\n'),
      }, true),
      onError: 'continue',
      position: { x: 2880, y: 120 },
    },
    {
      ...n('g19', 'data.firebaseUpdate', 'Save lead contact', {
        collection: "websiteOwnerLeads/{{$json.id}}/private",
        docId: 'main',
        mode: 'merge',
        data: `{{ ({ phone: ${chatBody}.profile.phone, phoneKey: ${chatBody}.profile.phoneKey, email: ${chatBody}.profile.email }) }}`,
      }, true),
      onError: 'continue',
      position: { x: 3200, y: 120 },
    },
  ];
}

/* ---------------------------------------------------------------- templates */

export const BUILT_IN_TEMPLATES: WorkflowTemplate[] = [
  builtIn({
    templateId: 'tpl_rent_reminder',
    name: 'Monthly rent reminder',
    description: 'On the 25th of every month, emails every tenant whose rent is still unpaid.',
    category: 'Tenants & owners',
    needs: [GOOGLE, 'A Google Sheet with the columns: Name, Email, Unit, Amount, Status (write “Unpaid” or “Paid”).'],
    setup: [PASTE, CONNECT, 'Change the day and time in “Every 25th” if you like.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every 25th, 10:00 AM', { mode: 'monthly', dayOfMonth: '25', time: '10:00', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.sheetsRead', 'Unpaid tenants', { ...SHEET, filters: [{ key: 'Status', value: 'Unpaid' }], returnMode: 'all', valueMode: 'formatted' }, true),
      n('s3', 'comm.gmailSend', 'Email the tenant', {
        to: '{{ $json.Email }}',
        subject: 'Rent reminder – {{ $json.Unit }}',
        format: 'text',
        body: 'Hi {{ $json.Name }},\n\nThis is a friendly reminder that the rent of {{ $json.Amount }} for {{ $json.Unit }} is due.\nIf you have already paid, please ignore this email.\n\nThank you,\nWidebed',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_checkin_reminder',
    name: 'Check-in reminder to guests',
    description: 'Every morning, emails the guests who check in tomorrow with their check-in details.',
    category: 'Guests',
    needs: [
      GOOGLE,
      'A Google Sheet with the columns: Guest, Email, Property, Check-in, Days to check-in.',
      'In “Days to check-in” put a formula that counts the days, e.g. =D2-TODAY() (D = the Check-in column), and copy it down.',
    ],
    setup: [PASTE, CONNECT, 'Edit the email text: add your check-in instructions, Wi-Fi, parking…', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 10:00 AM', { mode: 'daily', time: '10:00', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.sheetsRead', 'Guests arriving tomorrow', { ...SHEET, filters: [{ key: 'Days to check-in', value: '1' }], returnMode: 'all', valueMode: 'formatted' }, true),
      n('s3', 'comm.gmailSend', 'Email the guest', {
        to: '{{ $json.Email }}',
        subject: 'See you tomorrow at {{ $json.Property }}!',
        format: 'text',
        body: 'Hi {{ $json.Guest }},\n\nWe look forward to welcoming you tomorrow ({{ $json["Check-in"] }}) at {{ $json.Property }}.\n\nCheck-in is from 3:00 PM. Reply to this email if you need anything.\n\nSee you soon,\nWidebed',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_booking_to_sheet',
    name: 'Log new bookings in a sheet',
    description: 'When Widebed PMS reports a new booking, adds it as a row in a Google Sheet.',
    category: 'Bookings',
    needs: [
      GOOGLE,
      'A Google Sheet with the columns: Booking ID, Guest, Property, Check-in, Check-out, Nights.',
      'An Event source on the Credentials page, and the PMS sending the “booking.created” event.',
    ],
    setup: [PASTE, CONNECT, SHARE, 'Check the field names in “Add the booking” match what the PMS sends (open the trigger → Test data).', GO],
    definition: chain(
      n('s1', 'trigger.event', 'New booking (from PMS)', {
        eventName: 'booking.created',
        testData: '{ "bookingId": "B-102", "guestName": "Ana Lee", "propertyName": "Sunrise Suite A-12", "checkIn": "2026-12-01", "checkOut": "2026-12-04", "nights": 3 }',
      }),
      n('s2', 'comm.sheetsCreateRow', 'Add the booking', {
        ...SHEET,
        mode: 'fields',
        allowFormulas: false,
        columns: [
          { key: 'Booking ID', value: '{{ $json.data.bookingId }}' },
          { key: 'Guest', value: '{{ $json.data.guestName }}' },
          { key: 'Property', value: '{{ $json.data.propertyName }}' },
          { key: 'Check-in', value: '{{ $json.data.checkIn }}' },
          { key: 'Check-out', value: '{{ $json.data.checkOut }}' },
          { key: 'Nights', value: '{{ $json.data.nights }}' },
        ],
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_booking_housekeeping',
    name: 'Tell housekeeping about a new booking',
    description: 'When Widebed PMS reports a new booking, emails the housekeeping team the dates and property.',
    category: 'Team',
    needs: [GOOGLE, 'An Event source on the Credentials page, and the PMS sending the “booking.created” event.'],
    setup: ['Change the “To” address in “Email housekeeping” to your team’s email.', CONNECT, GO],
    definition: chain(
      n('s1', 'trigger.event', 'New booking (from PMS)', {
        eventName: 'booking.created',
        testData: '{ "bookingId": "B-102", "guestName": "Ana Lee", "propertyName": "Sunrise Suite A-12", "checkIn": "2026-12-01", "checkOut": "2026-12-04", "nights": 3 }',
      }),
      n('s2', 'comm.gmailSend', 'Email housekeeping', {
        to: 'housekeeping@widebed.com',
        subject: 'New booking: {{ $json.data.propertyName }} ({{ $json.data.checkIn }})',
        format: 'text',
        body: 'New booking {{ $json.data.bookingId }}\n\nProperty: {{ $json.data.propertyName }}\nGuest: {{ $json.data.guestName }}\nCheck-in: {{ $json.data.checkIn }}\nCheck-out: {{ $json.data.checkOut }}\nNights: {{ $json.data.nights }}\n\nPlease plan the cleaning before check-in.',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_payment_received',
    name: 'Mark a booking as paid',
    description: 'When a payment system calls this workflow’s web address, finds the booking in a sheet and sets it to “Paid”.',
    category: 'Bookings',
    needs: [GOOGLE, 'A Google Sheet with the columns: Booking ID, Status, Paid on.', 'A system that can call a web address (webhook) with { "bookingId": "…", "paidAt": "…" }.'],
    setup: [PASTE, CONNECT, SHARE, 'Publish, then copy the web address from the Webhook step and give it to the payment system.', GO],
    definition: chain(
      n('s1', 'trigger.webhook', 'Payment received', { method: 'POST', requireSignature: false, responseMode: 'accepted' }),
      n('s2', 'comm.sheetsUpdateRow', 'Set booking to Paid', {
        ...SHEET,
        matchColumn: 'Booking ID',
        matchValue: '{{ $json.body.bookingId }}',
        mode: 'fields',
        columns: [
          { key: 'Status', value: 'Paid' },
          { key: 'Paid on', value: '{{ $json.body.paidAt }}' },
        ],
        ifNotFound: 'error',
        multiple: 'first',
        allowFormulas: false,
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_website_enquiry',
    name: 'Website enquiry → sheet + email',
    description: 'When your website form sends an enquiry, saves it in a Google Sheet and emails the sales team.',
    category: 'Email',
    needs: [GOOGLE, 'A Google Sheet with the columns: Name, Email, Phone, Message.', 'A website form that can send to a web address (webhook).'],
    setup: [PASTE, CONNECT, SHARE, 'Change the “To” address in “Email sales”.', 'Publish, then copy the web address from the Webhook step into your website form.', GO],
    definition: chain(
      n('s1', 'trigger.webhook', 'Website form', { method: 'POST', requireSignature: false, responseMode: 'accepted' }),
      n('s2', 'comm.sheetsCreateRow', 'Save the enquiry', {
        ...SHEET,
        mode: 'fields',
        allowFormulas: false,
        columns: [
          { key: 'Name', value: '{{ $json.body.name }}' },
          { key: 'Email', value: '{{ $json.body.email }}' },
          { key: 'Phone', value: '{{ $json.body.phone }}' },
          { key: 'Message', value: '{{ $json.body.message }}' },
        ],
      }, true),
      n('s3', 'comm.gmailSend', 'Email sales', {
        to: 'sales@widebed.com',
        subject: 'New enquiry from {{ $json.Name }}',
        format: 'text',
        replyTo: '{{ $json.Email }}',
        body: 'Name: {{ $json.Name }}\nEmail: {{ $json.Email }}\nPhone: {{ $json.Phone }}\n\n{{ $json.Message }}\n\n(Saved in row {{ $json.row_number }} of the enquiries sheet.)',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_inbox_to_sheet',
    name: 'Save OTA booking emails to a sheet',
    description: 'Every 15 minutes, finds new booking emails (e.g. from Agoda) and saves the sender, subject and date in a Google Sheet.',
    category: 'Email',
    needs: [GOOGLE, 'A Google Sheet with the columns: Received, From, Subject, Preview.'],
    setup: ['Change the search in “New booking emails” (e.g. from:booking.com) — same as the Gmail search box.', PASTE, CONNECT, GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every 15 minutes', { mode: 'interval', every: 15, unit: 'minutes', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.gmailRead', 'New booking emails', { query: 'is:unread from:agoda.com subject:booking', maxResults: 20, includeBody: false, markAsRead: true }, true),
      n('s3', 'comm.sheetsCreateRow', 'Save to sheet', {
        ...SHEET,
        mode: 'fields',
        allowFormulas: false,
        columns: [
          { key: 'Received', value: '{{ $json.date }}' },
          { key: 'From', value: '{{ $json.from }}' },
          { key: 'Subject', value: '{{ $json.subject }}' },
          { key: 'Preview', value: '{{ $json.snippet }}' },
        ],
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_cleaning_check',
    name: 'Weekly cleaning check reminder',
    description: 'Every Monday and Thursday at 2 PM, reminds the housekeeping team to do the property checks.',
    category: 'Team',
    needs: [GOOGLE],
    setup: ['Change the “To” address and the checklist in the email.', 'Change the days or time in the first step if you like.', CONNECT, GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Mon & Thu, 2:00 PM', { mode: 'weekly', weekdays: ['1', '4'], time: '14:00', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.gmailSend', 'Remind housekeeping', {
        to: 'housekeeping@widebed.com',
        subject: 'Reminder: property checks today',
        format: 'text',
        body: 'Hi team,\n\nPlease complete today’s property checks:\n- Linen and towels stocked\n- Toiletries refilled\n- Air-con and lights working\n- Photos of any damage sent to the ops chat\n\nThank you!',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_owner_statement',
    name: 'Monthly note to property owners',
    description: 'On the last day of every month, emails each owner that their monthly statement is on the way.',
    category: 'Tenants & owners',
    needs: [GOOGLE, 'A Google Sheet with the columns: Owner, Email, Property.'],
    setup: [PASTE, CONNECT, 'Edit the email text to match how you send statements.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Last day of the month, 6 PM', { mode: 'monthly', dayOfMonth: 'L', time: '18:00', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.sheetsRead', 'All owners', { ...SHEET, filters: [], returnMode: 'all', valueMode: 'formatted' }, true),
      n('s3', 'comm.gmailSend', 'Email the owner', {
        to: '{{ $json.Email }}',
        subject: 'Your monthly statement for {{ $json.Property }}',
        format: 'text',
        body: 'Dear {{ $json.Owner }},\n\nThe month has closed for {{ $json.Property }}. Your statement will be sent within 5 working days.\n\nBest regards,\nWidebed',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_ai_website_chat',
    name: 'AI: chat box on your website',
    description: 'A chat bubble on your website. Visitors type a question, the AI answers right away in the chat box, remembers the conversation and can look things up in your Google Sheets.',
    category: 'AI',
    needs: [
      AI_NEED,
      'Optional: a Google account and Google Sheets with your FAQ or unit details, if the bot should look things up.',
      'Access to your website’s HTML (or a “custom code” box in your website builder).',
    ],
    setup: [
      'On “Website visitor message”, list your website address under “Websites that may call it” (e.g. https://www.widebed.com).',
      'On “AI Chatbot”, choose the AI connection and write the instructions. To let it search sheets, choose the Google account and add the sheet links (or delete the example list).',
      'Publish and switch to Active, and copy the webhook URL shown once.',
      'Click the “Website visitor message” step, copy the chat box code, paste your webhook URL into it, and put it on your website before </body>.',
      'Open your website and send a test message. Each message appears under Executions.',
    ],
    definition: chain(
      n('s1', 'trigger.webhook', 'Website visitor message', { method: 'POST', requireSignature: false, responseMode: 'reply', allowedOrigins: '', testData: JSON.stringify({ message: 'Hi, is parking free?', sessionId: 'test-visitor-1', page: 'https://www.widebed.com/' }, null, 2) }),
      n('s2', 'ai.chatbot', 'AI Chatbot', {
        message: '{{ $json.body.message }}',
        instructions: 'You are the friendly website assistant of Widebed, a short-term rental company in Malaysia. Answer in the visitor’s language, in 1–3 short sentences. Help with questions about our properties, booking and check-in. Never invent prices or availability: if you do not know, ask for their email or phone number so the team can reply.\n\nToday: {{ $today }}\nPage the visitor is on: {{ $json.body.page }}',
        conversationId: '{{ $json.body.sessionId }}',
        memoryMessages: 20,
        googleConnection: '',
        lookups: [{ name: 'FAQ', spreadsheet: '', sheet: 'FAQ', description: 'Common questions and answers: check-in time, parking, Wi-Fi, house rules, cancellations.' }],
        maxLookups: 3,
        saveAs: 'output',
      }, true),
      n('s3', 'comm.respondWebhook', 'Send the reply to the chat box', { bodyType: 'fields', bodyFields: [{ key: 'reply', value: '{{ $json.output }}' }], text: '', statusCode: 200 }),
    ),
  }),
  builtIn({
    templateId: 'tpl_ai_website_guest_chat',
    name: 'AI: website chat that knows the guest',
    description: 'Website chat box that first asks the visitor’s name, phone (with country code) and email, welcomes back guests found in Widebed PMS, gives the AI the guest’s PMS bookings, sorts each question by type and answers from the matching Google Sheets tab. “End chat” forgets the conversation.',
    category: 'AI',
    needs: [
      AI_NEED,
      GOOGLE,
      'A Firebase connection to Widebed PMS that may write (not read-only) whose allowed collections include tenants/*/private (the PMS keeps each guest’s name, phone and email there), offlineBookings, websiteOwnerLeads and websiteOwnerLeads/*/private (owner leads from the chat, shown in PMS Owner Leads).',
      'A Google Sheet with a “System Prompt” tab and one tab per kind of question (row 1 = column names): Property Units (every property Widebed manages), Maintenance Data, Customer Service Team (contact person and phone number per property) and FAQ.',
      'The chat box HTML block (docs/chat-box.html) on your website, with askDetails: true.',
    ],
    setup: [
      'On “Chat message”, list your website under “Websites that may call it”.',
      'On “Find guest by phone” / “by email”: choose the PMS Firebase connection. They search tenants/*/private by phoneKey (60123456789, like the PMS) and email; the email search needs one Firestore index (private: kind + email, collection group).',
      'On “Sort the question”: choose the AI connection. Each category name must be exactly the name of a tab in your sheet.',
      'On “System Prompt” and “Answer the question”: choose the Google account and paste the sheet link in every list; on “Answer the question” also choose the AI connection.',
      'On “Save website lead” and “Save lead contact”: choose the PMS Firebase connection. An owner who wants Widebed to manage their unit and taps “Yes, please contact me” is saved there and shows as New in PMS Owner Leads (source Website chat).',
      'Publish, switch to Active, copy the webhook URL into the chat box HTML block.',
    ],
    definition: {
      schemaVersion: 1,
      settings: {},
      nodes: [
        { ...n('g1', 'trigger.webhook', 'Chat message', {
          method: 'POST',
          requireSignature: false,
          responseMode: 'reply',
          allowedOrigins: '',
          testData: JSON.stringify({ action: 'message', message: 'What time is check-in?', sessionId: 'test-visitor-1', page: 'https://www.widebed.com/guest-support', profile: { name: 'Test Guest', phone: '+60123456789', phoneKey: '60123456789', countryCode: '+60', phoneNumber: '123456789', email: 'test@example.com' } }, null, 2),
        }), position: { x: 0, y: 240 } },
        { ...n('g2', 'logic.switch', 'What did the visitor do?', {
          value: '{{ $json.body.action }}',
          cases: [
            { id: 'c_start', label: 'start', value: 'start' },
            { id: 'c_message', label: 'message', value: 'message' },
            { id: 'c_end', label: 'end', value: 'end' },
          ],
          caseSensitive: false,
        }), position: { x: 320, y: 240 } },
        // Filled in the details form → look the guest up.
        // onError: 'continue' — if the lookup itself fails (e.g. a Firestore index still building), treat it the
        // same as "not found" instead of stopping the chat: the guest is welcomed as a new visitor either way.
        { ...n('g3', 'data.firebaseRead', 'Find guest by phone', { mode: 'query', collection: 'tenants/*/private', where: [{ field: 'kind', op: '==', value: 'tenant' }, { field: 'phoneKey', op: '==', value: '"{{ $json.body.profile.phoneKey }}"' }], limit: 1, saveAs: 'guestByPhone' }, true), position: { x: 640, y: 0 }, onError: 'continue' },
        { ...n('g4', 'data.firebaseRead', 'Find guest by email', { mode: 'query', collection: 'tenants/*/private', where: [{ field: 'kind', op: '==', value: 'tenant' }, { field: 'email', op: '==', value: "{{ $json.guestByPhone ? '' : $json.body.profile.email }}" }], limit: 1, saveAs: 'guestByEmail' }, true), position: { x: 960, y: 0 }, onError: 'continue' },
        { ...n('g5', 'logic.if', 'Returning guest?', { conditions: [{ left: '{{ $json.guestByPhone || $json.guestByEmail }}', operator: 'isNotEmpty', right: '' }], combine: 'and' }), position: { x: 1280, y: 0 } },
        { ...n('g6', 'comm.respondWebhook', 'Welcome back', { bodyType: 'fields', bodyFields: [{ key: 'reply', value: 'Welcome back, {{ $json.body.profile.name }}! Great to see you again. How can I help you today?' }], text: '', statusCode: 200 }), position: { x: 1600, y: -80 } },
        { ...n('g7', 'comm.respondWebhook', 'Welcome a new guest', { bodyType: 'fields', bodyFields: [{ key: 'reply', value: 'Hi {{ $json.body.profile.name }}, nice to meet you! What are you looking for today? For example a place to stay, prices, your booking or help during your stay.' }], text: '', statusCode: 200 }), position: { x: 1600, y: 80 } },
        // A question → sort it, read the bot's instructions, answer from the matching tab.
        { ...n('g8', 'ai.classify', 'Sort the question', {
          text: '{{ $json.body.message }}',
          categories: [
            { id: 'c_units', label: 'Property Units', value: 'About a unit or property: address, directions, parking, Wi-Fi, facilities, rooms, check-in steps' },
            { id: 'c_maint', label: 'Maintenance Data', value: 'Something is broken, dirty or not working; repairs and cleaning' },
            { id: 'c_team', label: 'Customer Service Team', value: 'Wants to talk to a person, contact numbers, complaints' },
            { id: 'c_faq', label: 'FAQ', value: 'General questions: prices, availability, how to book, policies, house rules, check-in and check-out times' },
            { id: 'c_owner', label: OWNER_CATEGORY, value: 'Owns a unit or house (or speaks for the owner) and wants Widebed to manage it, rent it out or work with us; asks about our management service, fees for owners or rental income' },
          ],
          instructions: `Greetings, thanks and short replies such as “yes” or “ok” belong to FAQ. A message that starts with “${FORM_MARK}” (the call-back form) belongs to ${OWNER_CATEGORY}.`,
        }, true), position: { x: 640, y: 280 } },
        { ...n('g14', 'data.firebaseRead', 'Find guest', { mode: 'query', collection: 'tenants/*/private', where: [{ field: 'kind', op: '==', value: 'tenant' }, { field: 'phoneKey', op: '==', value: '"{{ $json.body.profile.phoneKey }}"' }], limit: 1, saveAs: 'guest' }, true), position: { x: 960, y: 280 }, onError: 'continue' },
        { ...n('g15', 'data.firebaseRead', 'Their bookings', { mode: 'query', collection: 'offlineBookings', where: [{ field: 'tenantId', op: '==', value: "\"{{ $json.guest ? $json.guest.path.split('/')[1] : '' }}\"" }], limit: 10, saveAs: 'bookings' }, true), position: { x: 1280, y: 280 }, onError: 'continue' },
        { ...n('g9', 'comm.sheetsRead', 'System Prompt', { spreadsheet: '', sheet: 'System Prompt', headerRow: 1, filters: [], returnMode: 'first', valueMode: 'formatted' }, true), position: { x: 1600, y: 280 } },
        { ...n('g10', 'ai.chatbot', 'Answer the question', {
          message: "{{ $('Chat message').item.json.body.message }}",
          instructions: "{{ $json['System Prompt:'] }}\n\n[SYSTEM DATA]\nGuest name: {{ $('Chat message').item.json.body.profile.name }}\nGuest phone: {{ $('Chat message').item.json.body.profile.phone }}\nGuest email: {{ $('Chat message').item.json.body.profile.email }}\nToday's Date: {{ $today }}\nType of question: {{ $('Sort the question').item.json.category }}\nSearch the list “Best list for this question” first.\n\n[GUEST'S BOOKINGS FROM WIDEBED PMS]\n{{ ($('Their bookings').item.json.bookings || []).length ? $('Their bookings').item.json.bookings.map(b => b.bookingNo + ': ' + b.unitCode + ' at ' + b.propertyName + ', ' + b.arrival + ' to ' + b.departure + ' (' + b.status + ')').join('\\n') : 'No booking found for this phone number.' }}\nOnly talk about a booking after the guest gives its booking number and it is in this list.\n\n[CHAT BOX]\nWrite **double stars** around the most important facts (times, dates, prices, unit numbers, what the guest must do), at most 3 per reply.\nWhen you need details from the guest, ask in one short sentence and end your reply with a form, one box per detail, for example:\n[[ask: Booking number; Check-in date (date); Number of guests (number); Room type (choice: Studio/1 Bedroom/2 Bedroom); Phone (phone); Anything else (long, optional)]]\nBox types: date, time, number, email, phone, long, choice: A/B/C. Add optional for boxes the guest may leave empty. Ask only for what you need; never ask again for name, phone or email (you already have them).\n\n" + OWNER_LEAD_INSTRUCTIONS,
          conversationId: "{{ $('Chat message').item.json.body.sessionId }}",
          memoryMessages: 40,
          googleConnection: '',
          lookups: [
            { name: 'Best list for this question', spreadsheet: '', sheet: BEST_LIST_SHEET, description: 'The tab that matches the type of question. Search it first.' },
            ...OWNER_LEAD_LOOKUPS.map((l) => ({ ...l })),
          ],
          maxLookups: 4,
          saveAs: 'output',
        }, true), position: { x: 1920, y: 280 } },
        // An owner who said yes → save the lead in PMS (Owner Leads), then reply without the lead line.
        ...ownerLeadNodes(),
        { ...n('g11', 'comm.respondWebhook', 'Send the answer', { bodyType: 'fields', bodyFields: [{ key: 'reply', value: REPLY_WITHOUT_LEAD }], text: '', statusCode: 200 }), position: { x: 3520, y: 280 } },
        // End chat → forget the conversation.
        { ...n('g12', 'ai.chatForget', 'Forget the conversation', { conversationId: '{{ $json.body.sessionId }}' }), position: { x: 640, y: 520 } },
        { ...n('g13', 'comm.respondWebhook', 'Chat ended', { bodyType: 'fields', bodyFields: [{ key: 'reply', value: 'Chat ended. Thank you for chatting with Widebed!' }], text: '', statusCode: 200 }), position: { x: 960, y: 520 } },
      ],
      connections: [
        ['g1', 'main', 'g2'],
        ['g2', 'c_start', 'g3'], ['g3', 'main', 'g4'], ['g4', 'main', 'g5'], ['g5', 'true', 'g6'], ['g5', 'false', 'g7'],
        ['g2', 'c_message', 'g8'], ['g2', 'otherwise', 'g8'],
        ['g8', 'c_units', 'g14'], ['g8', 'c_maint', 'g14'], ['g8', 'c_team', 'g14'], ['g8', 'c_faq', 'g14'], ['g8', 'c_owner', 'g14'], ['g8', 'otherwise', 'g14'],
        ['g14', 'main', 'g15'], ['g15', 'main', 'g9'],
        ['g9', 'main', 'g10'], ['g10', 'main', 'g16'],
        ['g16', 'true', 'g17'], ['g17', 'main', 'g18'], ['g18', 'main', 'g19'], ['g19', 'main', 'g11'], ['g16', 'false', 'g11'],
        ['g2', 'c_end', 'g12'], ['g12', 'main', 'g13'],
      ].map(([source, sourceHandle, target], i) => ({ id: `c${i + 1}`, source: source!, sourceHandle: sourceHandle!, target: target!, targetHandle: 'main' })),
    },
  }),
  builtIn({
    templateId: 'tpl_ai_live_chat',
    name: 'AI: live chat guest assistant (GoHighLevel)',
    description: 'Answers every new GoHighLevel live-chat or WhatsApp message with AI, remembers each guest’s conversation and looks up bookings and units in Google Sheets — like the “Willow” n8n bot.',
    category: 'AI',
    needs: [
      AI_NEED,
      GOOGLE,
      'A GoHighLevel private integration token, saved on the Credentials page as an “API key / token” for services.leadconnectorhq.com.',
      'Google Sheets with your bookings and unit details (row 1 = column names).',
    ],
    setup: [
      'On “AI Chatbot”: choose the AI connection and the Google account, write the bot’s instructions, and paste the sheet links under “Lists the bot may search”.',
      'On “Reply in GoHighLevel”: choose your GoHighLevel key in “Sign in with”.',
      'Publish the workflow, copy the webhook address, and in GoHighLevel add a workflow “Customer replied → Webhook (POST)” to that address.',
      'Send a test message from GoHighLevel and open Executions to see each step.',
    ],
    definition: chain(
      n('s1', 'trigger.webhook', 'New chat message', { method: 'POST', requireSignature: false, testData: JSON.stringify({ contact_id: 'test-contact-1', full_name: 'Test Guest', phone: '+60123456789', message: { body: 'Hi, my booking number is WB-1029. What time is check-in?' } }, null, 2) }),
      n('s2', 'ai.chatbot', 'AI Chatbot', {
        message: '{{ $json.body.message.body }}',
        instructions: 'You are Willow, the friendly guest assistant of Widebed, a short-term rental company in Malaysia. Answer in the guest’s language, briefly and politely. Before sharing any booking or unit details, check the guest in “Booking Details” using their phone number or booking number. Never share door codes or Wi-Fi passwords unless the booking is confirmed and check-in is today. If you cannot help, say a team member will reply soon.\n\nGuest name: {{ $json.body.full_name }}\nGuest phone: {{ $json.body.phone }}\nToday: {{ $today }}',
        conversationId: '{{ $json.body.contact_id }}',
        memoryMessages: 20,
        googleConnection: '',
        lookups: [
          { name: 'Booking Details', spreadsheet: '', sheet: 'Booking Details', description: 'Bookings: guest name, phone, booking number, unit number, check-in and check-out dates. Use it first to check who the guest is.' },
          { name: 'Property Units', spreadsheet: '', sheet: 'Property Units', description: 'Unit details: address, parking, Wi-Fi, check-in steps. Only after the guest is verified in Booking Details, and search by their unit number.' },
        ],
        maxLookups: 4,
        saveAs: 'output',
      }, true),
      n('s3', 'data.httpRequest', 'Reply in GoHighLevel', {
        method: 'POST',
        url: 'https://services.leadconnectorhq.com/conversations/messages',
        auth: '',
        query: [],
        headers: [{ key: 'Version', value: '2021-07-28' }, { key: 'Accept', value: 'application/json' }],
        bodyType: 'fields',
        bodyFields: [
          { key: 'type', value: 'Live_Chat' },
          { key: 'contactId', value: '{{ $node["New chat message"].json.body.contact_id }}' },
          { key: 'message', value: '{{ $json.output }}' },
        ],
        body: '',
        timeoutMs: 15000,
        failOnHttpError: true,
      }),
    ),
  }),
  builtIn({
    templateId: 'tpl_ai_booking_emails',
    name: 'AI: booking emails → sheet',
    description: 'Every 15 minutes, AI reads new booking emails (e.g. from Agoda) and saves the guest, dates and property as a row in a Google Sheet.',
    category: 'AI',
    needs: [
      GOOGLE,
      AI_NEED,
      'A Google Sheet with the columns: Booking ID, Guest, Check-in, Check-out, Property, Amount.',
    ],
    setup: ['Change the search in “New booking emails” to match your booking emails.', PASTE, 'Choose the Google account and the AI connection on the steps with a warning.', 'Click “Test run” and check the new row is right before publishing.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every 15 minutes', { mode: 'interval', every: 15, unit: 'minutes', timezone: 'Asia/Kuala_Lumpur' }),
      n('s2', 'comm.gmailRead', 'New booking emails', { query: 'is:unread from:agoda.com subject:booking', maxResults: 20, includeBody: true, markAsRead: true }, true),
      n('s3', 'ai.extract', 'AI reads the booking', {
        text: 'Subject: {{ $json.subject }}\n\n{{ $json.body }}',
        fields: [
          { key: 'bookingId', value: 'Booking or reservation number' },
          { key: 'guestName', value: 'Full name of the guest' },
          { key: 'checkIn', value: 'Check-in date as YYYY-MM-DD' },
          { key: 'checkOut', value: 'Check-out date as YYYY-MM-DD' },
          { key: 'property', value: 'Name of the property, hotel or room' },
          { key: 'amount', value: 'Total price with currency, e.g. MYR 450.00' },
        ],
      }, true),
      n('s4', 'comm.sheetsCreateRow', 'Save to sheet', {
        ...SHEET,
        mode: 'fields',
        allowFormulas: false,
        columns: [
          { key: 'Booking ID', value: '{{ $json.bookingId }}' },
          { key: 'Guest', value: '{{ $json.guestName }}' },
          { key: 'Check-in', value: '{{ $json.checkIn }}' },
          { key: 'Check-out', value: '{{ $json.checkOut }}' },
          { key: 'Property', value: '{{ $json.property }}' },
          { key: 'Amount', value: '{{ $json.amount }}' },
        ],
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_ai_sort_guest_emails',
    name: 'AI: sort guest emails and draft replies',
    description: 'Every 15 minutes, AI sorts new guest emails. Complaints go to operations, cancellations to reservations, and for questions AI drafts a reply for your team to check.',
    category: 'AI',
    needs: [GOOGLE, AI_NEED],
    setup: [
      'Change the search in “New guest emails” (e.g. to:support@widebed.com).',
      'Change the “To” addresses of the three email steps to your teams.',
      'Choose the Google account and the AI connection on the steps with a warning.',
      'Edit the categories in “AI sorts the email” if you like — each one gets its own output.',
      GO,
    ],
    definition: {
      schemaVersion: 1,
      nodes: [
        { ...n('s1', 'trigger.schedule', 'Every 15 minutes', { mode: 'interval', every: 15, unit: 'minutes', timezone: 'Asia/Kuala_Lumpur' }), position: { x: 0, y: 160 } },
        { ...n('s2', 'comm.gmailRead', 'New guest emails', { query: 'is:unread to:support@widebed.com', maxResults: 20, includeBody: true, markAsRead: true }, true), position: { x: 320, y: 160 } },
        {
          ...n('s3', 'ai.classify', 'AI sorts the email', {
            text: 'Subject: {{ $json.subject }}\n\n{{ $json.body }}',
            categories: [
              { id: 'c_question', label: 'Question', value: 'Questions about the stay: availability, prices, check-in, parking, Wi-Fi' },
              { id: 'c_complaint', label: 'Complaint', value: 'Something is broken or dirty, noise, or the guest is unhappy' },
              { id: 'c_cancel', label: 'Cancellation', value: 'The guest wants to cancel, change dates or asks for a refund' },
            ],
            instructions: '',
          }, true),
          position: { x: 640, y: 160 },
        },
        {
          ...n('s4', 'ai.chat', 'AI drafts a reply', {
            prompt: 'Write a short, friendly reply to this guest email. Use the same language as the guest. If you are not sure about a fact, say a team member will confirm.\n\nFrom: {{ $json.from }}\nSubject: {{ $json.subject }}\n\n{{ $json.body }}',
            rules: 'You write for Widebed, a short-term rental company in Malaysia. Be warm and brief. Never promise refunds or discounts.',
            length: 'short',
            saveAs: 'draft',
          }, true),
          position: { x: 960, y: 0 },
        },
        {
          ...n('s5', 'comm.gmailSend', 'Send draft to the team', {
            to: 'support@widebed.com',
            subject: 'Suggested reply: {{ $json.subject }}',
            format: 'text',
            body: 'Guest: {{ $json.from }}\n\n--- Suggested reply (check before sending) ---\n{{ $json.draft }}\n\n--- Original email ---\n{{ $json.body }}',
          }, true),
          position: { x: 1280, y: 0 },
        },
        {
          ...n('s6', 'comm.gmailSend', 'Alert operations', {
            to: 'operations@widebed.com',
            subject: 'Guest complaint: {{ $json.subject }}',
            format: 'text',
            body: 'From: {{ $json.from }}\nWhy AI flagged it: {{ $json.reason }}\n\n{{ $json.body }}',
          }, true),
          position: { x: 960, y: 160 },
        },
        {
          ...n('s7', 'comm.gmailSend', 'Tell reservations', {
            to: 'reservations@widebed.com',
            subject: 'Cancellation / change request: {{ $json.subject }}',
            format: 'text',
            body: 'From: {{ $json.from }}\nWhy AI flagged it: {{ $json.reason }}\n\n{{ $json.body }}',
          }, true),
          position: { x: 960, y: 320 },
        },
      ],
      connections: [
        { id: 'c1', source: 's1', sourceHandle: 'main', target: 's2', targetHandle: 'main' },
        { id: 'c2', source: 's2', sourceHandle: 'main', target: 's3', targetHandle: 'main' },
        { id: 'c3', source: 's3', sourceHandle: 'c_question', target: 's4', targetHandle: 'main' },
        { id: 'c4', source: 's4', sourceHandle: 'main', target: 's5', targetHandle: 'main' },
        { id: 'c5', source: 's3', sourceHandle: 'c_complaint', target: 's6', targetHandle: 'main' },
        { id: 'c6', source: 's3', sourceHandle: 'c_cancel', target: 's7', targetHandle: 'main' },
      ],
      settings: {},
    },
  }),
  builtIn({
    templateId: 'tpl_pms_arrivals_tomorrow',
    name: 'PMS: tomorrow’s arrivals to housekeeping',
    description: 'Every evening at 6 PM, lists the offline bookings arriving tomorrow and emails the list to housekeeping in one email.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlineBookings'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address in “Email housekeeping”.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 6:00 PM', { mode: 'daily', time: '18:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Bookings arriving tomorrow', 'offlineBookings', [{ field: 'arrival', op: '==', value: '{{ $today.tomorrow }}' }]),
      n('s3', 'logic.filter', 'Not cancelled', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }], combine: 'and' }),
      n('s4', 'logic.combine', 'One list', { line: '• {{ $json.unitCode }} · {{ $json.propertyName }} · {{ $json.nights }} nights (until {{ $json.departure }})', saveAs: 'list', sortBy: 'propertyName' }),
      n('s5', 'comm.gmailSend', 'Email housekeeping', {
        to: 'housekeeping@widebed.com',
        subject: '{{ $json.count }} arrival(s) tomorrow, {{ $today.tomorrow }}',
        format: 'text',
        body: 'Hi team,\n\nThese units have guests arriving tomorrow ({{ $today.tomorrow }}). Please make sure they are cleaned and ready:\n\n{{ $json.list }}\n\nSent automatically from Widebed PMS data.',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_not_in_ezee',
    name: 'PMS: bookings not entered in eZee',
    description: 'Every morning, finds offline bookings that still have no eZee reservation number and reminds Operations.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlineBookings'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 10:00 AM', { mode: 'daily', time: '10:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Bookings without eZee no.', 'offlineBookings', [{ field: 'ezeeReservationNo', op: '==', value: '' }]),
      n('s3', 'logic.filter', 'Not cancelled', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }], combine: 'and' }),
      n('s4', 'logic.combine', 'One list', { line: '• {{ $json.id }} · {{ $json.unitCode }} · {{ $json.propertyName }} · arrives {{ $json.arrival }}', saveAs: 'list', sortBy: 'arrival' }),
      n('s5', 'comm.gmailSend', 'Remind Operations', {
        to: 'operations@widebed.com',
        subject: '{{ $json.count }} booking(s) still missing an eZee reservation number',
        format: 'text',
        body: 'Hi Operations,\n\nPlease enter these bookings in eZee and add the reservation number in the PMS (Tenant Leads → booking):\n\n{{ $json.list }}\n\nThank you!',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_stale_issues',
    name: 'PMS: issues with no update for 3 days',
    description: 'Every morning, finds open issues nobody has updated for more than 3 days and sends one reminder list.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'issues'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the number of days in “Not updated for 3+ days” if you like.', 'Change the “To” address.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 9:00 AM', { mode: 'daily', time: '09:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Open issues', 'issues', [{ field: 'status', op: '==', value: 'open' }], 300),
      n('s3', 'logic.filter', 'Not updated for 3+ days', { conditions: [{ left: '{{ $json.updatedAt }}', operator: 'moreThanDaysAgo', right: 3 }], combine: 'and' }),
      n('s4', 'logic.combine', 'One list', { line: '• {{ $json.id }} · {{ $json.unit }} ({{ $json.property }}) · {{ $json.title }} — last by {{ $json.lastBy }}', saveAs: 'list', sortBy: 'updatedAt' }),
      n('s5', 'comm.gmailSend', 'Remind the team', {
        to: 'operations@widebed.com',
        subject: '{{ $json.count }} open issue(s) with no update for 3+ days',
        format: 'text',
        body: 'Good morning,\n\nThese issues have had no update for more than 3 days (oldest first). Please update or close them in the PMS (Issues):\n\n{{ $json.list }}',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_lead_followup',
    name: 'PMS: tenant leads waiting for follow-up',
    description: 'Every morning, lists tenant leads still “New” after 2 days so someone calls them back.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlineInquiries'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address (e.g. the sales team).', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 9:30 AM', { mode: 'daily', time: '09:30', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'New tenant leads', 'offlineInquiries', [{ field: 'status', op: '==', value: 'new' }]),
      n('s3', 'logic.filter', 'Waiting 2+ days', { conditions: [{ left: '{{ $json.updatedAt }}', operator: 'moreThanDaysAgo', right: 2 }], combine: 'and' }),
      n('s4', 'logic.combine', 'One list', { line: '• {{ $json.id }} · looking for {{ $json.lookingFor }} · budget {{ $json.budget }} · follow-up: {{ $json.assignedTo }}', saveAs: 'list', sortBy: 'updatedAt' }),
      n('s5', 'comm.gmailSend', 'Remind sales', {
        to: 'sales@widebed.com',
        subject: '{{ $json.count }} tenant lead(s) waiting for a call back',
        format: 'text',
        body: 'Hi team,\n\nThese tenant leads are still “New” after 2 days. Please contact them and update the status in the PMS (Tenant Leads):\n\n{{ $json.list }}',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_unclear_payments',
    name: 'PMS: offline payments to check',
    description: 'Every day at 11 AM, lists offline payments still marked Unknown or Pending and emails Finance.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlinePayments'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 11:00 AM', { mode: 'daily', time: '11:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Unknown or Pending payments', 'offlinePayments', [{ field: 'status', op: 'in', value: ['Unknown', 'Pending'] }]),
      n('s3', 'logic.combine', 'One list', { line: '• {{ $json.date }} · {{ $json.unitCode }} ({{ $json.propertyName }}) · RM {{ $json.amount }} · {{ $json.status }}', saveAs: 'list', sortBy: 'date' }),
      n('s4', 'comm.gmailSend', 'Email Finance', {
        to: 'finance@widebed.com',
        subject: '{{ $json.count }} offline payment(s) to check',
        format: 'text',
        body: 'Hi Finance,\n\nThese offline payments are still Unknown or Pending (oldest first):\n\n{{ $json.list }}\n\nPlease check them in the PMS (Offline Payments).',
      }, true),
    ),
  }),
  /*
   * Phase 4, Milestone 2 — PMS-backed operational workflows (pre-arrival guest reminder,
   * missing check-in instructions, daily operations report). "Overdue maintenance alerts" is
   * already covered above by tpl_pms_stale_issues, so it is not duplicated here.
   *
   * Every field name used below (unitCode, propertyName, arrival, departure, status, tenantId,
   * issues.unit, issues.tags, issues.title — and tenants/*\/private's kind/phoneKey/email/name/phone)
   * is one already read or written elsewhere in this file or in apps/api/src/assistant/skills.ts,
   * never invented for these templates (PMS-03).
   */
  builtIn({
    templateId: 'tpl_pms_guest_prearrival_reminder',
    name: 'PMS: pre-arrival guest reminder (WhatsApp/SMS)',
    description: 'Every morning, finds bookings arriving tomorrow, looks up the guest’s phone number in Widebed PMS, and sends them a WhatsApp/SMS reminder through GoHighLevel.',
    category: 'Widebed PMS',
    needs: [
      PMS_NEED.replace('the collection used here', 'offlineBookings and tenants/*/private'),
      'A GoHighLevel private integration token, saved on the Credentials page as an “API key / token” for services.leadconnectorhq.com (Contacts and Conversations allowed).',
    ],
    setup: [
      PMS_CONNECT,
      'On “Send WhatsApp reminder”: choose the GoHighLevel key and replace YOUR_LOCATION_ID with your real GoHighLevel location ID (Settings → Business Profile).',
      'This assumes the PMS guest record (tenants/{tenantId}/private) has “name” and “phone” fields — if yours are named differently, change them in “Look up the guest” (the field to add the lookup as) and in “Send WhatsApp reminder”.',
      'Runs once per booking: it only matches the one day arrival is exactly tomorrow, so a guest is never reminded twice by this workflow.',
      GO,
    ],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 10:00 AM', { mode: 'daily', time: '10:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Bookings arriving tomorrow', 'offlineBookings', [{ field: 'arrival', op: '==', value: '{{ $today.tomorrow }}' }]),
      n('s3', 'logic.filter', 'Not cancelled', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }], combine: 'and' }),
      n('s4', 'data.firebaseRead', 'Look up the guest', { mode: 'query', collection: 'tenants/{{$json.tenantId}}/private', where: [{ field: 'kind', op: '==', value: 'tenant' }], limit: 1, saveAs: 'guest' }, true),
      n('s5', 'logic.filter', 'Has a phone number on file', { conditions: [{ left: '{{ $json.guest && $json.guest.phone }}', operator: 'isNotEmpty', right: '' }], combine: 'and' }),
      n('s6', 'comm.ghlMessage', 'Send WhatsApp reminder', {
        channel: 'WhatsApp',
        to: 'phone',
        phone: '{{ $json.guest.phone }}',
        name: '{{ $json.guest.name }}',
        locationId: 'YOUR_LOCATION_ID',
        message: 'Hi {{ $json.guest.name }}, this is a reminder from Widebed that your check-in at {{ $json.propertyName }} (unit {{ $json.unitCode }}) is tomorrow, {{ $json.arrival }}. We look forward to hosting you!',
        keepItem: false,
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_missing_checkin_instructions',
    name: 'PMS: arrivals missing check-in instructions',
    description: 'Every morning, finds bookings arriving within 2 days that have no “checkin” issue logged for their unit yet, and emails the list to Operations.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlineBookings and issues'), GOOGLE],
    setup: [
      PMS_CONNECT,
      'This assumes Operations tags an issue “checkin” once check-in instructions are sent for a unit — the same convention the “Find Missing Check-in Instructions” AI Skill uses. Ask Operations to adopt it if this list looks wrong.',
      'Change the “To” address.',
      GO,
    ],
    definition: {
      schemaVersion: 1,
      nodes: [
        n('s1', 'trigger.schedule', 'Every day, 8:00 AM', { mode: 'daily', time: '08:00', timezone: 'Asia/Kuala_Lumpur' }),
        { ...n('s2', 'data.firebaseRead', 'Arrivals in the next 2 days', { mode: 'query', collection: 'offlineBookings', where: [{ field: 'arrival', op: '>=', value: '{{ $today.date }}' }], orderBy: 'arrival', direction: 'asc', limit: 200 }, true), position: { x: 320, y: -80 } },
        { ...n('s3', 'logic.filter', 'Not cancelled, within 2 days', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }, { left: '{{ $json.arrival }}', operator: 'withinNextDays', right: 2 }], combine: 'and' }), position: { x: 640, y: -80 } },
        { ...pmsRead('s4', 'Issues tagged “checkin”', 'issues', [{ field: 'tags', op: 'array-contains', value: 'checkin' }], 500), position: { x: 320, y: 80 } },
        { ...n('s5', 'logic.merge', 'Match by unit', { mode: 'matchFields', fields: [{ key: 'unitCode', value: 'unit' }], join: 'left' }), position: { x: 960, y: 0 } },
        { ...n('s6', 'logic.filter', 'No matching issue', { conditions: [{ left: '{{ $json.tags }}', operator: 'isEmpty', right: '' }], combine: 'and' }), position: { x: 1280, y: 0 } },
        { ...n('s7', 'logic.combine', 'One list', { line: '• {{ $json.unitCode }} · {{ $json.propertyName }} · arrives {{ $json.arrival }}', saveAs: 'list', sortBy: 'arrival' }), position: { x: 1600, y: 0 } },
        { ...n('s8', 'comm.gmailSend', 'Remind Operations', {
          to: 'operations@widebed.com',
          subject: '{{ $json.count }} arrival(s) with no check-in instructions logged yet',
          format: 'text',
          body: 'Hi Operations,\n\nThese units have guests arriving within 2 days, with no issue tagged “checkin” logged yet:\n\n{{ $json.list }}\n\nPlease send check-in instructions and tag the issue “checkin” once sent.',
        }, true), position: { x: 1920, y: 0 } },
      ],
      connections: [
        { id: 'c1', source: 's1', sourceHandle: 'main', target: 's2', targetHandle: 'main' },
        { id: 'c2', source: 's1', sourceHandle: 'main', target: 's4', targetHandle: 'main' },
        { id: 'c3', source: 's2', sourceHandle: 'main', target: 's3', targetHandle: 'main' },
        { id: 'c4', source: 's3', sourceHandle: 'main', target: 's5', targetHandle: 'a' },
        { id: 'c5', source: 's4', sourceHandle: 'main', target: 's5', targetHandle: 'b' },
        { id: 'c6', source: 's5', sourceHandle: 'main', target: 's6', targetHandle: 'main' },
        { id: 'c7', source: 's6', sourceHandle: 'main', target: 's7', targetHandle: 'main' },
        { id: 'c8', source: 's7', sourceHandle: 'main', target: 's8', targetHandle: 'main' },
      ],
      settings: {},
    },
  }),
  builtIn({
    templateId: 'tpl_pms_daily_ops_report',
    name: 'PMS: daily operations report',
    description: 'Every morning, emails Operations one digest: every open issue, every arrival today and every departure today.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'issues and offlineBookings'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address.', 'If nothing is open and nobody arrives or leaves today, no email is sent.', GO],
    definition: {
      schemaVersion: 1,
      nodes: [
        n('s1', 'trigger.schedule', 'Every day, 7:00 AM', { mode: 'daily', time: '07:00', timezone: 'Asia/Kuala_Lumpur' }),
        { ...pmsRead('s2', 'Open issues', 'issues', [{ field: 'status', op: '==', value: 'open' }], 300), position: { x: 320, y: -160 } },
        { ...n('s3', 'data.editFields', 'Label: issue', { fields: [{ key: 'kind', value: 'issue' }, { key: 'label', value: '{{ "🔧 " + ($json.unit || "?") + " – " + ($json.title || "(no title)") }}' }], keepOthers: true, rename: [], remove: '' }), position: { x: 640, y: -160 } },
        { ...pmsRead('s4', 'Arrivals today', 'offlineBookings', [{ field: 'arrival', op: '==', value: '{{ $today.date }}' }], 200), position: { x: 320, y: 0 } },
        { ...n('s5', 'data.editFields', 'Label: arrival', { fields: [{ key: 'kind', value: 'arrival' }, { key: 'label', value: '{{ "🛎 arrival: " + $json.unitCode + " · " + $json.propertyName }}' }], keepOthers: true, rename: [], remove: '' }), position: { x: 640, y: 0 } },
        { ...pmsRead('s6', 'Departures today', 'offlineBookings', [{ field: 'departure', op: '==', value: '{{ $today.date }}' }], 200), position: { x: 320, y: 160 } },
        { ...n('s7', 'data.editFields', 'Label: departure', { fields: [{ key: 'kind', value: 'departure' }, { key: 'label', value: '{{ "🚪 departure: " + $json.unitCode + " · " + $json.propertyName }}' }], keepOthers: true, rename: [], remove: '' }), position: { x: 640, y: 160 } },
        { ...n('s8', 'logic.merge', 'Issues + arrivals', { mode: 'append', fields: [], join: 'left' }), position: { x: 960, y: -80 } },
        { ...n('s9', 'logic.merge', 'All three', { mode: 'append', fields: [], join: 'left' }), position: { x: 1280, y: 0 } },
        { ...n('s10', 'logic.combine', 'One digest', { line: '{{ $json.label }}', saveAs: 'list', sortBy: 'kind' }), position: { x: 1600, y: 0 } },
        { ...n('s11', 'comm.gmailSend', 'Email Operations', {
          to: 'operations@widebed.com',
          subject: 'Daily operations report — {{ $today.display }}',
          format: 'text',
          body: 'Good morning,\n\n{{ $json.count }} item(s) today:\n\n{{ $json.list }}\n\nSent automatically from Widebed PMS data.',
        }, true), position: { x: 1920, y: 0 } },
      ],
      connections: [
        { id: 'c1', source: 's1', sourceHandle: 'main', target: 's2', targetHandle: 'main' },
        { id: 'c2', source: 's1', sourceHandle: 'main', target: 's4', targetHandle: 'main' },
        { id: 'c3', source: 's1', sourceHandle: 'main', target: 's6', targetHandle: 'main' },
        { id: 'c4', source: 's2', sourceHandle: 'main', target: 's3', targetHandle: 'main' },
        { id: 'c5', source: 's4', sourceHandle: 'main', target: 's5', targetHandle: 'main' },
        { id: 'c6', source: 's6', sourceHandle: 'main', target: 's7', targetHandle: 'main' },
        { id: 'c7', source: 's3', sourceHandle: 'main', target: 's8', targetHandle: 'a' },
        { id: 'c8', source: 's5', sourceHandle: 'main', target: 's8', targetHandle: 'b' },
        { id: 'c9', source: 's8', sourceHandle: 'main', target: 's9', targetHandle: 'a' },
        { id: 'c10', source: 's7', sourceHandle: 'main', target: 's9', targetHandle: 'b' },
        { id: 'c11', source: 's9', sourceHandle: 'main', target: 's10', targetHandle: 'main' },
        { id: 'c12', source: 's10', sourceHandle: 'main', target: 's11', targetHandle: 'main' },
      ],
      settings: {},
    },
  }),
  /*
   * Phase 4, Milestone 4 — booking event pipeline. "Cancellation handling" is the event-triggered
   * template below; "check-out notification" and "housekeeping notification" are the two
   * schedule-based templates (the same proven departure==$today.date pattern as
   * tpl_pms_daily_ops_report, not a TMS "task" — no TMS integration exists in this codebase, so
   * nothing here assumes one). The cancellation template listens for the canonical
   * `booking.cancelled` event (apps/api/src/lib/booking-events.ts) — it only fires once the PMS
   * is configured to POST to /api/events/booking.cancelled with an event-source key; that
   * integration itself is not built (no real PMS webhook exists to build it against — see the
   * final report's deferred-dependencies section).
   */
  builtIn({
    templateId: 'tpl_pms_checkout_guest_thankyou',
    name: 'PMS: check-out thank-you message (WhatsApp/SMS)',
    description: 'Every morning, finds bookings departing today, looks up the guest’s phone number in Widebed PMS, and sends a thank-you / check-out reminder through GoHighLevel.',
    category: 'Widebed PMS',
    needs: [
      PMS_NEED.replace('the collection used here', 'offlineBookings and tenants/*/private'),
      'A GoHighLevel private integration token, saved on the Credentials page as an “API key / token” for services.leadconnectorhq.com (Contacts and Conversations allowed).',
    ],
    setup: [
      PMS_CONNECT,
      'On “Send check-out message”: choose the GoHighLevel key and replace YOUR_LOCATION_ID with your real GoHighLevel location ID (Settings → Business Profile).',
      'Runs once per booking: it only matches the one day departure is exactly today.',
      GO,
    ],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 9:00 AM', { mode: 'daily', time: '09:00', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Bookings departing today', 'offlineBookings', [{ field: 'departure', op: '==', value: '{{ $today.date }}' }]),
      n('s3', 'logic.filter', 'Not cancelled', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }], combine: 'and' }),
      n('s4', 'data.firebaseRead', 'Look up the guest', { mode: 'query', collection: 'tenants/{{$json.tenantId}}/private', where: [{ field: 'kind', op: '==', value: 'tenant' }], limit: 1, saveAs: 'guest' }, true),
      n('s5', 'logic.filter', 'Has a phone number on file', { conditions: [{ left: '{{ $json.guest && $json.guest.phone }}', operator: 'isNotEmpty', right: '' }], combine: 'and' }),
      n('s6', 'comm.ghlMessage', 'Send check-out message', {
        channel: 'WhatsApp',
        to: 'phone',
        phone: '{{ $json.guest.phone }}',
        name: '{{ $json.guest.name }}',
        locationId: 'YOUR_LOCATION_ID',
        message: 'Hi {{ $json.guest.name }}, thank you for staying at {{ $json.propertyName }} (unit {{ $json.unitCode }})! We hope you enjoyed your stay. Safe travels!',
        category: 'transactional',
        keepItem: false,
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_pms_housekeeping_checkout_notice',
    name: 'PMS: housekeeping check-out notice',
    description: 'Every morning, emails Operations the units departing today, so housekeeping knows which units need turning over.',
    category: 'Widebed PMS',
    needs: [PMS_NEED.replace('the collection used here', 'offlineBookings'), GOOGLE],
    setup: [PMS_CONNECT, 'Change the “To” address to your housekeeping team if different from Operations.', 'If nobody departs today, no email is sent.', GO],
    definition: chain(
      n('s1', 'trigger.schedule', 'Every day, 8:30 AM', { mode: 'daily', time: '08:30', timezone: 'Asia/Kuala_Lumpur' }),
      pmsRead('s2', 'Bookings departing today', 'offlineBookings', [{ field: 'departure', op: '==', value: '{{ $today.date }}' }]),
      n('s3', 'logic.filter', 'Not cancelled', { conditions: [{ left: '{{ $json.status }}', operator: 'notEquals', right: 'cancelled' }], combine: 'and' }),
      n('s4', 'logic.combine', 'List the units', { line: '{{ $json.unitCode }} · {{ $json.propertyName }} (booking {{ $json.bookingNo }})', saveAs: 'list', sortBy: 'unitCode' }),
      n('s5', 'comm.gmailSend', 'Email Operations', {
        to: 'operations@widebed.com',
        subject: '{{ $json.count }} unit(s) need housekeeping today — {{ $today.display }}',
        format: 'text',
        body: 'Hi team,\n\nThese units are checking out today and will need turning over:\n\n{{ $json.list }}\n\nSent automatically from Widebed PMS data.',
      }, true),
    ),
  }),
  builtIn({
    templateId: 'tpl_booking_cancelled_notify',
    name: 'PMS: booking cancelled — notify Operations',
    description: 'When the PMS reports a booking was cancelled, emails Operations with the booking details.',
    category: 'Widebed PMS',
    needs: [
      GOOGLE,
      'The PMS (or whatever system cancels bookings) must be set up to call POST /api/events/booking.cancelled with an Event Source key (Credentials → “Event source” — see the Events doc). This is a separate integration step from connecting the PMS’s Firestore read access used by the other PMS templates, and is not built yet — ask your developer.',
    ],
    setup: [
      'Create (or reuse) an Event Source key on the Credentials page and give it to whoever configures the PMS’s outgoing webhooks.',
      'Change the “To” address if different from Operations.',
      'The booking fields below (bookingNo, unitCode, propertyName, reason) are only shown if the PMS actually sends them — this event’s payload has no required fields yet (see apps/api/src/lib/booking-events.ts), so missing ones show as “(not given)”.',
      GO,
    ],
    definition: chain(
      n('s1', 'trigger.event', 'Booking cancelled', { eventName: 'booking.cancelled' }),
      n('s2', 'comm.gmailSend', 'Email Operations', {
        to: 'operations@widebed.com',
        subject: 'Booking cancelled: {{ $json.data.bookingNo || "(not given)" }}',
        format: 'text',
        body:
          'A booking was cancelled:\n\n' +
          'Booking: {{ $json.data.bookingNo || "(not given)" }}\n' +
          'Unit: {{ $json.data.unitCode || "(not given)" }} · {{ $json.data.propertyName || "(not given)" }}\n' +
          'Reason: {{ $json.data.reason || "(not given)" }}\n' +
          'Reported by: {{ $json.source }} at {{ $json.receivedAt }}',
      }, true),
    ),
  }),
];

/**
 * Copy of a definition that is safe to store as a template: no chosen connections, no run data.
 *
 * A node's connection isn't only its top-level `credentialId` — some node types (e.g. the AI Chatbot's
 * "Google account", the HTTP Request node's "Sign in with") store a second connection id in a plain
 * config field, declared on the node's descriptor as `{ type: 'credential' }`. Clearing only
 * `credentialId` left that second id in the stored template, readable by `GET /templates` to every
 * caller (not just the creator) — `descriptorOf` (the registry isn't reachable from this shared
 * package) is how the caller supplies those per-node-type field names.
 */
export function templateSafeDefinition(def: WorkflowDefinition, descriptorOf: (type: string) => NodeDescriptor | undefined): WorkflowDefinition {
  const copy: WorkflowDefinition = JSON.parse(JSON.stringify(def));
  for (const node of copy.nodes) {
    if ('credentialId' in node) node.credentialId = null;
    for (const f of credentialFields(descriptorOf(node.type))) {
      if (node.config && f.key in node.config) node.config[f.key] = '';
    }
  }
  return copy;
}
