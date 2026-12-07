import type { AcpQuestionRequest } from '../acp/contracts';

type Json = Record<string, unknown>;
const record = (value: unknown): Json =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const filled = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

// Not confirmed against a captured frame: the CLI names a question's write-in property after its select property.
const WRITE_IN_SUFFIXES = ['_other', '_write_in'];

interface Choice { label: string; value: string }
interface Field { key: string; question: string; multiSelect: boolean; choices: Choice[]; required: boolean; writeIn?: string }

/** The offered values of a select schema (`enum` or `oneOf`/`anyOf` of `{const, title}`), or null when it is neither. */
function choicesOf(schema: Json): Choice[] | null {
  const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : null;
  let choices: Choice[];
  if (titled) {
    choices = titled.map(record).map(({ const: value, title }) => ({ value: value as string, label: filled(title) ? title : value as string }));
  } else if (Array.isArray(schema.enum)) {
    const names = Array.isArray(schema.enumNames) && schema.enumNames.length === schema.enum.length ? schema.enumNames : [];
    choices = schema.enum.map((value, index) => ({ value, label: filled(names[index]) ? names[index] : value }));
  } else return null;
  const labels = new Set(choices.map(choice => choice.label));
  return choices.length && choices.every(choice => filled(choice.value) && filled(choice.label)) && labels.size === choices.length ? choices : null;
}

/**
 * An `elicitation/create` form that asks questions: a string select property (one answer) or an array of a select
 * (several) per question, each with an optional plain string property for a written answer. Anything else, such
 * as URL mode, another property type or a required write-in, is left unmapped: no answer is guessed.
 */
export function antigravityQuestion(message: Json): AcpQuestionRequest | null {
  if (message.method !== 'elicitation/create' || message.id == null) return null;
  const params = record(message.params);
  const schema = record(params.requestedSchema);
  const properties = Object.entries(record(schema.properties));
  if (params.mode !== 'form' || schema.type !== 'object' || !properties.length) return null;
  const required = new Set(Array.isArray(schema.required) ? schema.required : []);
  const fields: Field[] = [];
  const plain: string[] = [];
  for (const [key, value] of properties) {
    const property = record(value);
    const single = property.type === 'string' ? choicesOf(property) : null;
    if (property.type === 'string' && !single) {
      if (property.enum || property.oneOf || property.anyOf) return null;
      plain.push(key);
      continue;
    }
    const choices = single ?? (property.type === 'array' ? choicesOf(record(property.items)) : null);
    const question = filled(property.title) ? property.title : property.description;
    if (!choices || !filled(question)) return null;
    fields.push({ key, question, multiSelect: !single, choices, required: required.has(key) });
  }
  if (!fields.length) return null;
  for (const key of plain) {
    const field = fields.find(({ key: selectKey }) => WRITE_IN_SUFFIXES.some(suffix => key === selectKey + suffix));
    // A write-in that belongs to no question, or that the form requires, cannot be filled with certainty.
    if (!field || field.writeIn || required.has(key)) return null;
    // A required select cannot be left out when only text is given, so such a question takes no written answer.
    if (!field.required) field.writeIn = key;
  }
  const reply = (result: Json) => ({ jsonrpc: '2.0', id: message.id, result });
  return {
    id: `antigravity-elicitation-${message.id}`,
    questions: fields.map(({ key, question, multiSelect, choices, writeIn }) =>
      ({ id: key, question, multiSelect, options: choices.map(choice => choice.label), allowOther: Boolean(writeIn) })),
    answer: selected => {
      const content: Json = {};
      for (const { key, question, multiSelect, choices, writeIn } of fields) {
        const labels = selected[key] ?? [];
        if (!labels.length) throw new Error(`no answer for "${question}"`);
        if (labels.length > 1 && !multiSelect) throw new Error(`"${question}" takes one answer`);
        const chosen = labels.flatMap(label => choices.filter(choice => choice.label === label).map(choice => choice.value));
        const written = labels.filter(label => !choices.some(choice => choice.label === label));
        if (written.length && !writeIn) throw new Error(`"${written[0]}" is not an option of "${question}"`);
        if (written.length > 1) throw new Error(`"${question}" takes one written answer`);
        if (chosen.length) content[key] = multiSelect ? chosen : chosen[0];
        if (written.length) content[writeIn!] = written[0];
      }
      return reply({ action: 'accept', content });
    },
    cancel: () => reply({ action: 'cancel' }),
  };
}

/** The JSON-RPC error for a form that is not shown as a question; the CLI then asks in chat. */
export function rejectElicitation(message: Json): Json {
  return { jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'antigravity-acp: this form cannot be shown as a question' } };
}
