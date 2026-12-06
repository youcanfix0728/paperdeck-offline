const $ = id => document.getElementById(id);
let provider = localStorage.getItem('paperdeck-chat-provider') === 'chatgpt' ? 'chatgpt' : 'basic';
let connection = {};
let basicReady = false;
let poll;
let catalogAccount;
let generation = 0;

async function api(resource, body) {
  const options = body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  };
  const response = await fetch('/api/chatgpt/' + resource, options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'ChatGPT 연결을 확인하지 못했습니다.');
  return result;
}

function update() {
  const chatgpt = provider === 'chatgpt';
  $('basicAI').setAttribute('aria-pressed', String(!chatgpt));
  $('chatgptAI').setAttribute('aria-pressed', String(chatgpt));
  $('chatgptModel').hidden = !chatgpt || !connection.connected || !$('chatgptModel').options.length;
  $('connectChatGPT').hidden = !chatgpt || (connection.connected && !connection.pending) || connection.available === false;
  $('connectChatGPT').textContent = connection.pending ? '연결 취소' : 'ChatGPT로 계속하기';
  $('providerStatus').textContent = chatgpt
    ? connection.pending ? '브라우저에서 연결을 완료해 주세요.' : connection.error || (connection.connected
      ? connection.account || 'ChatGPT 연결됨' : '지원되는 ChatGPT 플랜으로 질문할 수 있습니다.')
    : basicReady ? '' : '기본 AI 연결을 확인해 주세요.';
  $('settingsHealth').textContent = chatgpt ? $('providerStatus').textContent
    : basicReady ? '기본 AI 연결이 설정되어 있습니다.' : '기본 AI가 연결되지 않았습니다. Paperdeck 설치 안내에서 설정 방법을 확인해 주세요.';
  $('chatgptAccountActions').hidden = !chatgpt;
  $('disconnectChatGPT').hidden = !connection.connected;
  $('questionDisclosure').textContent = chatgpt ? '질문과 원문 발췌를 ChatGPT에 보냅니다.' : '질문과 원문 발췌를 AI에 보냅니다.';
}

export async function refreshChatConnection() {
  const request = ++generation;
  try {
    const status = await api('status');
    if (request !== generation) return;
    connection = status;
    const accountPicker = $('chatgptAccount');
    const selected = accountPicker.value;
    accountPicker.replaceChildren(...(status.accounts || []).map(account => new Option(account.label, account.id, false, account.id === (selected || status.active))));
    $('connectSavedChatGPT').disabled = !accountPicker.options.length || status.pending;
    $('connectNewChatGPT').disabled = status.pending;
    if (!connection.connected || catalogAccount !== connection.active) {
      $('chatgptModel').replaceChildren();
      catalogAccount = null;
    }
    update();
    if (provider === 'chatgpt' && connection.connected && catalogAccount !== connection.active) {
      const { models } = await api('models');
      if (request !== generation) return;
      const preferred = localStorage.getItem('paperdeck-chatgpt-model');
      $('chatgptModel').replaceChildren(...models.map(model => new Option(model.name, model.id, false, model.id === preferred)));
      if (!models.length) connection.error = '이 계정에서 사용할 수 있는 ChatGPT 모델이 없습니다.';
      else catalogAccount = connection.active;
    }
  } catch (error) {
    if (request !== generation) return;
    connection.error = error.message;
  }
  update();
  return connection;
}

export function setBasicConnection(ready) {
  basicReady = ready;
  update();
}

export function chatSelection() {
  return { provider, model: provider === 'chatgpt' ? $('chatgptModel').value : undefined,
    ready: provider === 'chatgpt' ? Boolean(connection.connected && $('chatgptModel').value) : basicReady };
}

async function start(account) {
  if (connection.pending) {
    clearTimeout(poll);
    try { await api('cancel', {}); await refreshChatConnection(); }
    catch (error) { connection.error = error.message; update(); }
    return;
  }
  const tab = window.open('about:blank', '_blank');
  if (!tab) { connection.error = '팝업을 허용하고 다시 시도해 주세요.'; update(); return; }
  tab.opener = null;
  try {
    const { url } = await api('connect', { account });
    if (new URL(url).origin !== 'https://auth.openai.com') throw new Error('공식 ChatGPT 연결 주소를 확인하지 못했습니다.');
    tab.location.replace(url);
    connection.pending = true;
    update();
    const check = async () => {
      const status = await refreshChatConnection();
      if (status?.pending) poll = setTimeout(check, 1400);
    };
    poll = setTimeout(check, 1000);
  } catch (error) {
    tab.close();
    connection.error = error.message;
    update();
  }
}

$('basicAI').onclick = () => {
  provider = 'basic';
  localStorage.setItem('paperdeck-chat-provider', provider);
  update();
};
$('chatgptAI').onclick = () => {
  provider = 'chatgpt';
  localStorage.setItem('paperdeck-chat-provider', provider);
  update();
  refreshChatConnection();
};
$('connectChatGPT').onclick = () => start(connection.active || connection.accounts?.at(-1)?.id);
$('connectSavedChatGPT').onclick = () => start($('chatgptAccount').value);
$('connectNewChatGPT').onclick = () => start();
$('chatgptModel').onchange = () => localStorage.setItem('paperdeck-chatgpt-model', $('chatgptModel').value);
$('disconnectChatGPT').onclick = async () => {
  try {
    connection = await api('disconnect', {});
    $('chatgptModel').replaceChildren();
    catalogAccount = null;
  } catch (error) { connection.error = error.message; }
  update();
};
update();
