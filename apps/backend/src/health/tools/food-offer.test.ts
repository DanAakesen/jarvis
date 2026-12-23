import { describe, expect, it, vi } from 'vitest';
import type { ApprovalModelPrompt } from '../../core/approval-interpreter.js';
import type { ConversationMessage } from '../../core/conversation-store.js';
import { prepareMeal } from '../nutrition/model.js';
import { resolveFoodOffer } from './food-offer.js';

const signal = new AbortController().signal;
function message(id: string, role: ConversationMessage['role'], text: string, at: string): ConversationMessage {
  return { id, role, text, at: new Date(at), sessionId: '4', model: null };
}
const original = message('1', 'dan', 'What would a double smash burger without fries or mayo come to?', '2026-11-30T22:52:00Z');
const offer = message('2', 'jarvis', 'About 850 kcal, 45 g protein and 55 g fat for the double smash burger.', '2026-11-30T22:52:02Z');
const reply = message('3', 'dan', 'Sounds good, log it for lunch today', '2026-11-30T23:15:00Z');
const food = { mealName: 'double smash burger', energyKcal: { value: 850, quote: '850 kcal' },
  proteinGrams: { value: 45, quote: '45 g protein' }, carbohydratesGrams: null,
  fatGrams: { value: 55, quote: '55 g fat' }, fiberGrams: null };
const accepted = { status: 'approved', offerMessageId: offer.id, food, mealType: 'lunch', mealDate: '2026-12-01', localTime: null };
const input = { source: reply, history: [original, offer] };

describe('conversational food offers', () => {
  it('binds the owner’s approval and lunch date to the exact earlier offer and its displayed totals', async () => {
    const model = vi.fn(async (p: ApprovalModelPrompt) => {
      expect(JSON.parse(p.user)).toMatchObject({ reply: { id: '3', text: reply.text, date: '2026-12-01' },
        history: [{ id: '1', date: '2026-11-30' }, { id: '2', text: offer.text }] });
      return JSON.stringify(accepted);
    });
    expect(await resolveFoodOffer({ ...input, model }, signal)).toEqual({ status: 'approved', origin: 'conversation', offerMessageId: '2',
      requestedDates: ['2026-12-01'], food: { mealName: 'double smash burger', mealType: 'lunch', occurredAt: '2026-12-01T22:52:00.000Z',
        energyKcal: 850, proteinGrams: 45, carbohydratesGrams: null, fatGrams: 55, fiberGrams: null } });
  });

  it('returns every day the reply asks for without moving the estimate to one of them', async () => {
    const result = await resolveFoodOffer({ ...input,
      model: async () => JSON.stringify({ ...accepted, mealDate: null, mealDates: ['2026-12-01', '2026-11-30'] }) }, signal);
    expect(result).toMatchObject({ status: 'approved', requestedDates: ['2026-12-01', '2026-11-30'],
      food: { occurredAt: original.at.toISOString() } });
  });

  it('preserves the original Copenhagen day through a later confirmation when no scheduling change was requested', async () => {
    const result = await resolveFoodOffer({ ...input, source: { ...reply, text: 'Det må du gerne 🫶' },
      model: async () => JSON.stringify({ ...accepted, mealType: null, mealDate: null }) }, signal);
    expect(result).toMatchObject({ status: 'approved', food: { mealType: null, occurredAt: original.at.toISOString() } });
  });

  it('uses the saved draft as the sole source of nutrition while allowing a different day and meal', async () => {
    const meal = prepareMeal({ id: 'burger', idempotencyKey: 'entry-burger', mealName: 'double smash burger', mealType: 'dinner',
      captureMethod: 'text', confidence: 'estimate', components: [], energyKcal: 851, fatGrams: 54,
      occurredAt: original.at.toISOString(), provenance: {} }, original.at.toISOString());
    const draft = { messageId: original.id, meal };
    const model = async () => JSON.stringify({ ...accepted, offerMessageId: draft.messageId, food: null, localTime: '12:30' });
    expect(await resolveFoodOffer({ ...input, model, draft }, signal)).toMatchObject({
      status: 'approved', origin: 'draft', offerMessageId: '1', food: {
        mealType: 'lunch', energyKcal: 851, fatGrams: 54, proteinGrams: null, occurredAt: '2026-12-01T11:30:00.000Z',
      },
    });
  });

  it.each([
    ['new', 'Could you also log my shake?'], ['revised', 'I had two patties more than that.'],
    ['declined', 'Leave that one out.'], ['unanswered', 'How much protein is that per patty?'],
  ])('propagates %s without returning a writable meal', async (status, text) => {
    const result = await resolveFoodOffer({ ...input, source: { ...reply, text }, model: async () => JSON.stringify({ status }) }, signal);
    expect(result).toEqual({ status });
  });

  it.each([
    { ...accepted, offerMessageId: original.id },
    { ...accepted, food: { ...food, proteinGrams: { value: 66, quote: '45 g protein' } } },
    { ...accepted, food: { ...food, energyKcal: { value: 50, quote: '50 kcal' } } },
    { ...accepted, food: { ...food, carbohydratesGrams: { value: 110, quote: '110 g carbs' } } },
    { ...accepted, food: { ...food, mealName: 'four portions' } },
    { ...accepted, mealDate: '2026-02-31' },
    { ...accepted, mealDate: null, mealDates: ['2026-11-30', '2026-11-30'] },
    { ...accepted, mealDates: ['2026-11-30', '2026-11-29'] },
  ])('rejects unsupported evidence or an invalid date', async output => {
    const result = await resolveFoodOffer({ ...input, model: async () => JSON.stringify(output) }, signal);
    expect(result).toEqual({ status: 'unanswered' });
  });

  it('accepts either message that shows the pending draft, but not a stale or unrelated one', async () => {
    const meal = prepareMeal({ id: 'burger', idempotencyKey: 'entry-burger', mealName: 'double smash burger', mealType: 'lunch',
      captureMethod: 'text', confidence: 'estimate', components: [], energyKcal: 850, proteinGrams: 45, fatGrams: 55,
      occurredAt: original.at.toISOString(), provenance: {} }, original.at.toISOString());
    const draft = { messageId: '3', meal };
    const shown = message('4', 'jarvis', 'Double smash burger: 850 kcal. Save this estimate?', '2026-11-30T23:15:02Z');
    const yes = message('5', 'dan', 'Yes', '2026-11-30T23:16:00Z');
    const resolve = async (output: object, history = [original, offer, reply, shown]) => resolveFoodOffer({ source: yes, history, draft,
      model: async () => JSON.stringify({ ...accepted, mealType: null, mealDate: null, ...output }) }, signal);
    const approvedDraft = { status: 'approved', origin: 'draft', offerMessageId: '3', food: { energyKcal: 850, proteinGrams: 45 } };
    expect(await resolve({ offerMessageId: '2' })).toMatchObject(approvedDraft);
    expect(await resolve({ offerMessageId: '4', food: null })).toMatchObject(approvedDraft);
    const changed = { ...offer, text: 'About 900 kcal for the double smash burger.' };
    expect(await resolve({ offerMessageId: '2', food: { ...food, energyKcal: { value: 900, quote: '900 kcal' },
      proteinGrams: null, fatGrams: null } }, [original, changed, reply, shown])).toEqual({ status: 'unanswered' });
    expect(await resolve({ offerMessageId: '2', food: null })).toEqual({ status: 'unanswered' });
    // Without quantities, only the question Dan is directly answering counts.
    const recipe = message('41', 'jarvis', 'Want a recipe?', '2026-11-30T23:15:30Z');
    expect(await resolveFoodOffer({ source: { ...yes, id: '50' }, history: [original, offer, reply, shown, recipe], draft,
      model: async () => JSON.stringify({ ...accepted, offerMessageId: '4', food: null }) }, signal)).toEqual({ status: 'unanswered' });
  });

  it('reads quantities written with chat emphasis', async () => {
    const bold = { ...offer, text: 'About **850** kcal, **45** g protein and **55** g fat for the double smash burger.' };
    expect(await resolveFoodOffer({ source: reply, history: [original, bold], model: async () => JSON.stringify(accepted) }, signal))
      .toMatchObject({ status: 'approved', food: { energyKcal: 850, proteinGrams: 45, fatGrams: 55 } });
  });

  it('excludes foreign and later turns and avoids an extraction call when there was no prior offer', async () => {
    const model = vi.fn(async () => JSON.stringify(accepted));
    const result = await resolveFoodOffer({ ...input, model, history: [original, { ...offer, sessionId: '5' }, { ...offer, id: '4' }] }, signal);
    expect(result).toEqual({ status: 'no_offer' });
    expect(model).not.toHaveBeenCalled();
  });

  it('distinguishes a provider outage from an owner who has not answered', async () => {
    expect(await resolveFoodOffer({ ...input, model: async () => undefined }, signal)).toEqual({ status: 'unavailable' });
  });
});

describe('approving an estimate of a photo', () => {
  const upload = { id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', name: 'image.jpg', contentType: 'image/jpeg', size: 4321 };
  const look = { source: 'camera' as const, capturedAt: '2026-12-01T12:00:00Z', description: 'En flaske proteindrik.',
    visualPath: 'caption' as const, visualReason: 'image_accepted' };
  const sent = message('3', 'dan', '', '2026-12-01T12:00:00Z');
  const uploaded = { ...sent, attachments: [upload] };
  const seen = { ...sent, metadata: { visualContext: look } };
  const shown = { ...message('4', 'jarvis', 'For 220 ml anslår jeg: Protein: 24 g Kalorier: ca. **101** kcal Fedt: 0 g',
    '2026-12-01T12:00:02Z'), replyToTurnId: '3' };
  const banana = message('1', 'dan', 'How much is a banana?', '2026-12-01T08:00:00Z');
  const bananaOffer = message('2', 'jarvis', 'A banana is about 90 kcal.', '2026-12-01T08:00:02Z');
  const yes = message('9', 'dan', 'Log den', '2026-12-01T12:01:00Z');
  const output = (mealName: string, offerMessageId = '4') => ({ status: 'approved', offerMessageId, mealType: null, mealDate: null,
    localTime: null, food: { mealName, energyKcal: { value: 101, quote: '101 kcal' }, proteinGrams: { value: 24, quote: '24 g' },
      carbohydratesGrams: null, fatGrams: { value: 0, quote: '0 g' }, fiberGrams: null } });
  type History = Parameters<typeof resolveFoodOffer>[0]['history'];
  async function resolve(history: History, mealName: string, describePhoto?: () => Promise<string | null>,
    answer: object = output(mealName)) {
    let prompt = '';
    const result = await resolveFoodOffer({ source: yes, history, describePhoto, model: async (input) => {
      prompt = input.user;
      return JSON.stringify(answer);
    } }, signal);
    return { result, asked: (JSON.parse(prompt).history as { id: string; photo?: string }[]) };
  }
  const saved = (mealName: string) => ({ status: 'approved', origin: 'conversation',
    food: { mealName, energyKcal: 101, proteinGrams: 24, fatGrams: 0, carbohydratesGrams: null } });

  it('lets the interpreter name the food from a camera look or an uploaded picture’s stored description', async () => {
    const camera = await resolve([seen, shown], 'proteindrik');
    expect(camera.result).toMatchObject(saved('proteindrik'));
    expect(camera.asked[0]!.photo).toBe(look.description);
    const describePhoto = vi.fn(async () => 'A bottle of protein drink.');
    const attached = await resolve([uploaded, shown], 'protein drink', describePhoto);
    expect(attached.result).toMatchObject(saved('protein drink'));
    expect(attached.asked[0]!.photo).toBe('A bottle of protein drink.');
    expect(describePhoto).toHaveBeenCalledWith(upload.id);
  });

  it.each([['an uploaded photo nothing describes', uploaded, null], ['a camera look in other words', seen, null],
    ['an upload described in another language', uploaded, 'A bottle of protein drink.']] as const)(
    'saves the shown numbers for %s without inventing a name', async (_, photo, description) => {
      const { result } = await resolve([photo, shown], 'skyr', async () => description);
      expect(result).toMatchObject(saved('Photo meal'));
    });

  it('does not take the name of an earlier meal for the photographed one', async () => {
    const { result } = await resolve([banana, bananaOffer, uploaded, shown], 'banana');
    expect(result).toMatchObject(saved('Photo meal'));
  });

  it.each<[string, ConversationMessage[]]>([
    ['a text-only estimate after an unrelated picture', [{ ...uploaded, id: '1' }, message('2', 'dan', 'What is in my usual?', '2026-12-01T12:00:00Z'), shown]],
    ['a document instead of a picture', [{ ...sent, attachments: [{ ...upload, contentType: 'application/pdf' }] } as ConversationMessage, shown]],
    ['a shared screen', [{ ...seen, metadata: { visualContext: { ...look, source: 'screen' } } }, shown]],
    ['a camera look Jarvis never saw', [{ ...sent, metadata: { visualContext: { source: 'camera', capturedAt: look.capturedAt,
      visualPath: 'caption', visualReason: 'vision_failed' } } }, shown]],
    ['a newer picture after the estimate', [uploaded, shown, { ...uploaded, id: '5', at: shown.at } as ConversationMessage]],
  ])('rejects an invented name for %s', async (_, history) => {
    const { result, asked } = await resolve(history, 'proteindrik', async () => 'A car.');
    expect(result).toEqual({ status: 'unanswered' });
    expect(asked.every(entry => entry.photo === undefined)).toBe(true);
  });

  it('gives a picture estimate no special standing once a newer estimate exists', async () => {
    const newer = message('6', 'jarvis', 'About 300 kcal for the soup.', '2026-12-01T12:00:40Z');
    const { result } = await resolve([uploaded, shown, message('5', 'dan', 'And soup?', '2026-12-01T12:00:30Z'), newer],
      'proteindrik', async () => 'proteindrik');
    expect(result).toEqual({ status: 'unanswered' });
  });

  const total = { ...shown, text: 'I dag har du spist 1800 kcal.' };
  const macroTotal = { ...shown, text: 'I dag har du spist 1800 kcal og 90 g protein fra 500 g mad.' };
  const portionTotal = { ...shown, text: 'For 500 g mad i dag: 1800 kcal og 90 g protein.' };
  const diaryRead = { ...uploaded, toolCalls: [{ id: '1', tool: 'health_query', outcome: 'ok' as const, taskId: null }] };
  it.each<[string, History]>([
    ['a bare daily total', [uploaded, total]],
    ['a total Jarvis read from the diary', [diaryRead, macroTotal]],
    ['a summary that answers no turn', [uploaded, { ...macroTotal, replyToTurnId: undefined }]],
    ['a total with a stated portion that Jarvis read from the diary', [diaryRead, portionTotal]],
    ['a total with a stated portion that answers no turn', [uploaded, { ...portionTotal, replyToTurnId: undefined }]],
  ])('does not save %s as the pictured meal', async (_, history) => {
    const answer = output('proteindrik');
    Object.assign(answer.food, { energyKcal: { value: 1800, quote: '1800 kcal' }, proteinGrams: null, fatGrams: null });
    expect((await resolve(history, 'proteindrik', async () => 'proteindrik', answer)).result).toEqual({ status: 'unanswered' });
  });

  it('drops the picture once Jarvis has looked at something newer', async () => {
    const newer = [{ ...seen, id: '5', at: shown.at, metadata: { visualContext: { ...look, description: 'A banana.' } } },
      message('6', 'jarvis', 'Det ligner en banan.', '2026-12-01T12:00:30Z')];
    expect((await resolve([seen, shown, ...newer], 'proteindrik')).result).toEqual({ status: 'unanswered' });
  });

  it('does not let one shown figure stand for two nutrients', async () => {
    for (const quote of ['24 g', 'Protein: 24 g']) {
      const answer = output('proteindrik');
      Object.assign(answer.food, { carbohydratesGrams: { value: 24, quote } });
      expect((await resolve([seen, shown], 'proteindrik', undefined, answer)).result).toEqual({ status: 'unanswered' });
    }
    const equal = output('proteindrik');
    Object.assign(equal.food, { proteinGrams: { value: 10, quote: '10 g' }, fatGrams: { value: 10, quote: '10 g' } });
    const offer = { ...shown, text: '220 ml: 101 kcal. Protein: 10 g Fedt: 10 g' };
    expect((await resolve([seen, offer], 'proteindrik', undefined, equal)).result)
      .toMatchObject({ status: 'approved', food: { proteinGrams: 10, fatGrams: 10 } });
  });

  const amount = (value: number, quote: string) => ({ value, quote });
  it.each<[string, string, object]>([
    ['a volume as carbohydrates', shown.text, { carbohydratesGrams: amount(220, '220 ml') }],
    ['a volume as carbohydrates beside a second portion figure', `${shown.text}. Flasken vejer 230 g.`,
      { carbohydratesGrams: amount(220, '220 ml') }],
    ['the portion weight as carbohydrates', shown.text.replace('220 ml', '220 g'), { carbohydratesGrams: amount(220, '220 g') }],
    ['a volume as energy', shown.text, { energyKcal: amount(220, '220 ml') }],
    ['repeated protein as carbohydrates', `${shown.text}. I alt 24 g protein.`, { carbohydratesGrams: amount(24, '24 g') }],
    ['protein only as carbohydrates', shown.text, { proteinGrams: null, carbohydratesGrams: amount(24, '24 g') }],
    ['an amount no label binds as carbohydrates', 'For 220 ml anslår jeg: Proteinindhold på 24 g, ca. 101 kcal.',
      { proteinGrams: null, fatGrams: null, carbohydratesGrams: amount(24, '24 g') }],
  ])('does not save %s', async (_, text, mixedUp) => {
    const answer = output('proteindrik');
    Object.assign(answer.food, mixedUp);
    expect((await resolve([seen, { ...shown, text }], 'proteindrik', undefined, answer)).result).toEqual({ status: 'unanswered' });
  });

  it.each([
    'I dag har du spist 1800 kcal og 90g protein.',
    'I dag har du spist 1800 kcal. Protein i alt: 90 g',
    'I dag: 1800 kcal, 90 g of protein og 40 g sukker.',
    '| Kalorier | 1800 kcal |\n| Protein | 90 g |',
    'I dag har du spist 1800 kcal og proteinen er på 90 g.',
    'I dag: 1800 kcal og 90 g proteiner.',
    'I dag har du spist 1800 kcal, og protein i dag er 90 g.',
    'I dag: 1800 kcal. Proteinindholdet er 90 g.',
    'Today you are at 1800 kcal, and your protein came to 90 g.',
    'I dag: 1800 kcal, og proteinen står for 90 g.',
    'I dag: 1800 kcal.\n90 g: protein',
  ])('does not count a nutrient amount as the portion in "%s"', async text => {
    for (const macros of [{ proteinGrams: amount(90, '90') }, { carbohydratesGrams: amount(90, '90') }, {}]) {
      const answer = output('proteindrik');
      Object.assign(answer.food, { energyKcal: amount(1800, '1800 kcal'), proteinGrams: null, fatGrams: null }, macros);
      const { result, asked } = await resolve([seen, { ...shown, text }], 'proteindrik', undefined, answer);
      expect(result).toEqual({ status: 'unanswered' });
      expect(asked.every(entry => entry.photo === undefined)).toBe(true);
    }
  });

  it.each([
    'For 220 ml anslår jeg: Protein: 24 g Fedt: 0 g Kalorier: ca. 101 kcal',
    'Protein 24 g Fedt 0 g, 101 kcal for 220 ml.',
    '220 g: 101 kcal, 24 g protein 0 g fedt',
    '**220 g:**\n\n- Kalorier: 101 kcal\n- Protein: 24 g\n- Fedt: 0 g',
    '220 g – ca. 101 kcal, 24 g protein, 0 g fedt',
    'En flaske på 330 ml: ca. 101 kcal, 24 g protein og 0 g fedt.',
    'Mit bud for 220 ml er 101 kcal, 24 g protein og 0 g fedt.',
    'En portion på 220 g: 101 kcal, 24 g protein, 0 g fedt',
    '**Portion:** 220 ml\n- *Kalorier*: 101 kcal\n- *Protein*: ca. 24 g\n- *Fedt*: 0 g',
    'Portion: 220 g\nKalorier: 101 kcal\nProtein 24 g\nFedt 0 g',
    'For 220 ml I estimate: Protein: 24 g, Calories: about 101 kcal, Fat: 0 g',
    'Serving size: 220 g. 101 kcal, 24 g protein, 0 g fat.',
  ])('still saves the estimate written as "%s"', async text => {
    expect((await resolve([seen, { ...shown, text }], 'proteindrik')).result).toMatchObject(saved('proteindrik'));
  });

  const wordings = [
    'Protein: cirka 24 g', 'Proteiner: 24 g', 'Protein - 24 g', '24 g valleprotein', 'Protein: omkring 24 g',
    'Protein about 24 g', 'Protein omkring 24 g', 'Proteinindhold: 24 g', 'Proteinindhold på 24 g', 'Protein (ca. 24 g)',
  ].flatMap(protein => [
    `For 220 ml: 101 kcal. ${protein}. Fedt: 0 g`,
    `101 kcal for 220 ml\n${protein}\nFedt - 0 g`,
    `Portion: 220 g / 101 kcal / ${protein} / Fedt cirka 0 g`,
  ]).concat('101 kcal. Portion: 220 g / Protein 24 g / Fedt 0 g');
  const namedUpload = { ...uploaded, text: 'Hvad er der i min skyr?' };

  it.each(wordings)('saves named food and an unnamed picture written as "%s"', async text => {
    expect((await resolve([namedUpload, { ...shown, text }], 'skyr')).result).toMatchObject(saved('skyr'));
    expect((await resolve([uploaded, { ...shown, text }], 'skyr', async () => null)).result).toMatchObject(saved('Photo meal'));
  });

  it('keeps named food in other wording but never moves a figure to another nutrient', async () => {
    const text = 'For 220 ml: 101 kcal. Heraf udgør protein hele 24 g. Fedt: 0 g';
    expect((await resolve([namedUpload, { ...shown, text }], 'skyr')).result).toMatchObject(saved('skyr'));
    for (const [offered, mixedUp] of [
      [shown.text, { proteinGrams: null, carbohydratesGrams: { value: 24, quote: '24 g' } }],
      [shown.text, { carbohydratesGrams: { value: 220, quote: '220 ml' } }],
      [shown.text.replace('24 g', 'cirka 24 g'), { carbohydratesGrams: { value: 24, quote: '24 g' } }],
    ] as const) {
      const answer = output('skyr');
      Object.assign(answer.food, mixedUp);
      expect((await resolve([namedUpload, { ...shown, text: offered }], 'skyr', undefined, answer)).result)
        .toEqual({ status: 'unanswered' });
    }
  });

  it.each([
    'I dag har du spist 1800 kcal og drukket 2 l vand.',
    'I dag: 1800 kcal, og du er oppe på 2 l vand.',
    'Today: 1800 kcal and 2 liters of water.',
    'I dag: 1800 kcal. Væske: 2 l',
  ])('does not count an unrelated volume as the portion in "%s"', async text => {
    const answer = output('proteindrik');
    Object.assign(answer.food, { energyKcal: { value: 1800, quote: '1800 kcal' }, proteinGrams: null, fatGrams: null });
    expect((await resolve([seen, { ...shown, text }], 'proteindrik', undefined, answer)).result).toEqual({ status: 'unanswered' });
  });

  it.each([
    'Flaske: 220 ml\nKalorier: 101 kcal\nProtein: 24 g\nFedt: 0 g',
    '## 220 ml\n101 kcal, 24 g protein, 0 g fedt',
    '| Mængde | 220 ml |\n|---|---|\n| Kalorier | 101 kcal |\n| Protein | 24 g |\n| Fedt | 0 g |',
    '| Portion | 220 g |\n| Kalorier | 101 kcal |\n| Protein | 24 g |\n| Fedt | 0 g |',
    'Jeg vurderer 220 ml til 101 kcal, 24 g protein og 0 g fedt.',
    'Flasken rummer 220 ml: 101 kcal, 24 g protein, 0 g fedt',
    'Indhold 220 ml. 101 kcal, 24 g protein, 0 g fedt',
    'Den 220 ml store flaske har 101 kcal, 24 g protein og 0 g fedt.',
    '🥤 220 ml proteindrik – 101 kcal, 24 g protein, 0 g fedt',
    'Cirka 220 ml, 101 kcal, 24 g protein, 0 g fedt',
    'En 220 ml shake med vand: 101 kcal, 24 g protein, 0 g fedt',
    'En flaske proteinvand (220 ml): 101 kcal, 24 g protein, 0 g fedt',
  ])('saves an unnamed picture estimate laid out as "%s"', async text => {
    expect((await resolve([uploaded, { ...shown, text }], 'skyr', async () => null)).result).toMatchObject(saved('Photo meal'));
  });

  it.each([
    'I dag: 1800 kcal og vand på 2 l.',
    'I dag: 1800 kcal. Vand (2 l)',
    'I dag: 1800 kcal og en 2 l flaske vand.',
    '| Kalorier | 1800 kcal |\n| Vand | 2 l |',
    'I dag: 1800 kcal. Vandindtaget er ca. 2 l.',
    'I dag: 1800 kcal og 2 liter koldt postevand.',
    'Today: 1800 kcal. Water intake: 2 liters',
  ])('does not count water as the portion in "%s"', async text => {
    const answer = output('proteindrik');
    Object.assign(answer.food, { energyKcal: { value: 1800, quote: '1800 kcal' }, proteinGrams: null, fatGrams: null });
    expect((await resolve([seen, { ...shown, text }], 'proteindrik', undefined, answer)).result).toEqual({ status: 'unanswered' });
  });

  it.each(['Arla Protein: 101 kalorier, 24 g protein, 0 g fedt', 'Lavt fedt: 101 kal, 24 g protein, 0 g fedt',
    'Arla Protein: ca. 101 kalorie, 24 g protein, 0 g fedt'])('reads Danish calories in "%s" as energy only', async text => {
    const named = { ...uploaded, text: 'Min Arla Protein' };
    const unit = text.match(/101 kal\p{L}*/u)![0];
    const answer = output('Arla Protein');
    Object.assign(answer.food, { energyKcal: { value: 101, quote: unit } });
    expect((await resolve([named, { ...shown, text }], 'Arla Protein', undefined, answer)).result)
      .toMatchObject(saved('Arla Protein'));
    for (const macro of ['proteinGrams', 'carbohydratesGrams', 'fatGrams', 'fiberGrams']) {
      const mixedUp = output('Arla Protein');
      Object.assign(mixedUp.food, { energyKcal: { value: 101, quote: unit }, proteinGrams: null, fatGrams: null,
        [macro]: { value: 101, quote: unit } });
      expect((await resolve([named, { ...shown, text }], 'Arla Protein', undefined, mixedUp)).result)
        .toEqual({ status: 'unanswered' });
    }
  });

  it.each([
    'I dag: 1800 kcal, og du har drukket 2 l.',
    'I dag har du drukket 2 l, spist 1800 kcal.',
    'I dag: 1800 kcal. Du har drukket ca. 2 l i dag',
    'I dag: 1800 kcal og 2 l med vand.',
    'I dag: 1800 kcal og 2 l i væske.',
  ])('does not count fluid intake as the portion in "%s"', async text => {
    const answer = output('proteindrik');
    Object.assign(answer.food, { energyKcal: { value: 1800, quote: '1800 kcal' }, proteinGrams: null, fatGrams: null });
    expect((await resolve([seen, { ...shown, text }], 'proteindrik', undefined, answer)).result).toEqual({ status: 'unanswered' });
  });

  it.each(['Du har drukket 330 ml, ca. 101 kcal, 24 g protein, 0 g fedt',
    'Du har drukket 330 ml proteindrik: 101 kcal, 24 g protein, 0 g fedt',
  ])('still saves the drink written as "%s"', async text => {
    expect((await resolve([seen, { ...shown, text }], 'proteindrik')).result).toMatchObject(saved('proteindrik'));
  });

  it('checks units for named food in a picture reply that states no portion', async () => {
    const named = { ...uploaded, text: 'Min shake med 300 ml vand' };
    const offer = { ...shown, text: 'Anslået for hele shaken, rørt op med 300 ml vand: 101 kcal, 24 g protein og 0 g fedt.' };
    expect((await resolve([named, offer], 'shake')).result).toMatchObject(saved('shake'));
    for (const mixedUp of [
      { proteinGrams: { value: 300, quote: '300 ml' } },
      { energyKcal: { value: 24, quote: '24 g' } },
      { carbohydratesGrams: { value: 101, quote: '101 kcal' } },
      { proteinGrams: null, carbohydratesGrams: { value: 24, quote: '24 g' } },
    ]) {
      const answer = output('shake');
      Object.assign(answer.food, mixedUp);
      expect((await resolve([named, offer], 'shake', undefined, answer)).result).toEqual({ status: 'unanswered' });
    }
  });

  it('still requires the shown numbers', async () => {
    const answer = output('proteindrik');
    answer.food.energyKcal = { value: 202, quote: '202 kcal' };
    expect(await resolveFoodOffer({ source: yes, history: [seen, shown], model: async () => JSON.stringify(answer) }, signal))
      .toEqual({ status: 'unanswered' });
  });
});
