// The ambiguity card shown when the bot is addressed without a document or a
// troubleshooting signal. It only routes: the engine owns the state and the
// actual fault/requirement flows.

const plain = (content) => ({ tag: 'plain_text', content });
const div = (content) => ({ tag: 'div', text: plain(content) });
const column = (elements) => ({ tag: 'column', width: 'weighted', weight: 1, elements });
const row = (columns) => ({ tag: 'column_set', flex_mode: 'none', horizontal_spacing: '8px', columns });

function card({ title, subtitle, template, elements }) {
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      width_mode: 'default',
      summary: { content: title },
    },
    header: {
      title: plain(title),
      template,
      subtitle: plain(subtitle),
      icon: { tag: 'standard_icon', token: 'file-form_colorful' },
    },
    body: {
      direction: 'vertical',
      padding: '12px',
      vertical_spacing: '8px',
      elements,
    },
  };
}

function button(name, label, value, type = 'default') {
  return {
    tag: 'button',
    name,
    text: plain(label),
    type,
    width: 'fill',
    behaviors: [{ type: 'callback', value }],
  };
}

export function buildIntentCard({ originMessageId, chatId, question = '', allowRequirements = true } = {}) {
  const base = { workflow: 'intent', originMessageId, chatId };
  const columns = [
    column([button('intent_fault', '故障排查', { ...base, action: 'fault' }, 'primary')]),
  ];
  const elements = [
    div(question ? `收到：${String(question).slice(0, 200)}` : '收到你的消息。'),
    div('请选择要进行的操作；10 分钟内有效。'),
  ];
  if (allowRequirements) {
    columns.push(column([button('intent_requirements', '需求分析', { ...base, action: 'requirements' })]));
  } else {
    elements.push(div('需求分析仅对配置的白名单成员开放。'));
  }
  elements.push(row(columns));
  return card({
    title: '需要我做什么？',
    subtitle: '故障排查 / 需求分析',
    template: 'blue',
    elements,
  });
}

export function buildIntentHelpCard({ originMessageId } = {}) {
  return card({
    title: '需求分析',
    subtitle: '等待文档',
    template: 'green',
    elements: [
      div('请发送在线文档链接（docx / wiki）或 .docx / .md / .txt 文件。'),
      div('5 分钟内有效；发送后我会直接开始 M1 分析。'),
      div(`原消息：${String(originMessageId ?? '').slice(0, 60)}`),
    ],
  });
}

export function buildIntentResolvedCard({ action } = {}) {
  if (action === 'expired') {
    return card({
      title: '操作已超时',
      subtitle: '请重新 @ 我',
      template: 'grey',
      elements: [div('该选择已超过 10 分钟，请重新 @ 我并说明要做故障排查还是需求分析。')],
    });
  }
  return card({
    title: '操作已受理',
    subtitle: action === 'fault' ? '故障排查' : '需求分析',
    template: 'grey',
    elements: [
      div(action === 'fault' ? '已转入故障排查，请按卡片继续确认。' : '需求分析：请在 5 分钟内发送文档链接或文件。'),
    ],
  });
}
