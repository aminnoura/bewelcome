import { blockText, clean, intFrom, type Root } from './util.ts';

export interface FaqRecord {
  categoryId?: number;
  category: string;
  questionId?: number;
  question: string;
  answerText: string;
  answerHtml: string;
}

/** /faq/{category}: <dl id="faqs"><dt id="question56">Q</dt><dd>A</dd>… */
export function parseFaq(root: Root, path: string): FaqRecord[] {
  const dl = root.querySelector('dl#faqs');
  if (!dl) return [];
  const category = clean(root.querySelector('main h2')?.textContent);
  const categoryId = intFrom(/^\/faq\/(\d+)/, path);
  const out: FaqRecord[] = [];
  const children = dl.childNodes.filter((n) => 'tagName' in n) as Root[];
  for (let i = 0; i < children.length; i++) {
    const dt = children[i];
    if (dt.tagName !== 'DT') continue;
    const dd = children[i + 1]?.tagName === 'DD' ? children[i + 1] : undefined;
    out.push({
      categoryId,
      category,
      questionId: intFrom(/question(\d+)/, dt.getAttribute('id')),
      question: clean(dt.textContent),
      answerText: blockText(dd),
      answerHtml: dd?.innerHTML.replace(/^<span><\/span>/, '').trim() ?? '',
    });
  }
  return out;
}
