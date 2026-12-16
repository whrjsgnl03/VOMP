import React, { useEffect, useRef, useState } from 'react';
import { Copy, RotateCw, Settings2, Terminal as TerminalIcon, X } from 'lucide-react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';

const THEME = {
  background: '#0d0c12', foreground: '#f3f2f5', cursor: '#b9b7ff', cursorAccent: '#0d0c12',
  selectionBackground: '#8b84e066', yellow: '#ffd343', brightYellow: '#ffe07a',
  blue: '#9d97ff', brightBlue: '#b9b7ff', green: '#91e3aa', red: '#ff8d9c',
};

// 백엔드가 터미널 기능을 지원하지 않는 이전 버전일 때의 안내.
function explain(failure) {
  return failure.status === 404 && failure.message === 'Not Found'
    ? '서버 업데이트가 아직 끝나지 않아 터미널을 열 수 없습니다.' : failure.message;
}

// 203.0.113.10, ubuntu@example.com:2222, ssh ubuntu@example.com -p 2222를 모두 받는다.
function parseAddress(text) {
  const value = text.trim().replace(/^ssh(:\/\/|\s+)/, '');
  const flag = value.match(/\s-p\s*(\d+)/);
  const match = value.replace(/\s-p\s*\d+/, '').trim().replace(/\/$/, '').match(/^(?:([^@\s]+)@)?([^@\s]+)$/);
  if (!match) return null;
  const port = match[2].match(/^([^:]+):(\d+)$/);
  return { user: match[1] || null, host: port ? port[1] : match[2], port: Number(flag?.[1] || port?.[2] || 22) };
}

function Setup({ project, api, onSaved, forTraffic }) {
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const backendHost = project.backend_url ? new URL(project.backend_url).hostname : '';
  const saved = project.ssh_host ? project.ssh_user + '@' + project.ssh_host + (project.ssh_port === 22 ? '' : ':' + project.ssh_port) : '';

  async function submit(event) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const target = forTraffic
      ? { host: fields.get('address').trim(), user: fields.get('user').trim(), port: Number(fields.get('port') || 22) }
      : parseAddress(fields.get('address'));
    if (!target) return setError('서버 주소를 확인하세요. 예: ubuntu@203.0.113.10');
    setPending(true);
    setError('');
    try {
      await api('/projects/' + project.id + '/terminal', { method: 'POST', body: JSON.stringify(target) });
      onSaved();
    } catch (failure) {
      setError(explain(failure));
      setPending(false);
    }
  }

  return <form className="form terminal-setup" onSubmit={submit}>
    <label>{forTraffic && !backendHost && project.traffic_discovery === 'cdn' ? '원본 서버 주소' : '서버 주소'}
      <input name="address" defaultValue={forTraffic ? project.ssh_host || backendHost || project.traffic_address || '' : saved}
        maxLength={330} placeholder={forTraffic ? 'server.example.com' : 'ubuntu@203.0.113.10'}
        autoCapitalize="none" autoCorrect="off" spellCheck={false} autoFocus required />
    </label>
    {forTraffic ? <>
      <label>SSH 계정 이름<input name="user" required maxLength={64} defaultValue={project.ssh_user || ''} placeholder="ubuntu" /></label>
      <details className="ssh-fields"><summary>포트 변경</summary>
        <label>SSH 포트<input name="port" type="number" min={1} max={65535} defaultValue={project.ssh_port || 22} /></label>
      </details>
    </> : <p className="muted small">한 번 연결한 계정은 기억하므로, 다음부터는 주소만 입력해도 됩니다.</p>}
    {error && <div role="alert" className="error">{error}</div>}
    <button className="button primary" disabled={pending}>{pending ? '확인 중…' : '연결'}</button>
  </form>;
}

function FirstLogin({ message, command, method, setMethod, onLogin }) {
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);

  async function submit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    if (method === 'password') return onLogin({ password: data.get('password') });
    const file = data.get('key');
    if (!file?.size || file.size > 32768) return setError('SSH 개인 키 파일을 선택하세요.');
    onLogin({ private_key: await file.text(), passphrase: data.get('passphrase') });
  }

  async function copy() {
    await navigator.clipboard.writeText(command);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return <form className="form first-login" onSubmit={submit}>
    <p role="alert">{message}</p>
    <div className="filters" aria-label="로그인 방법">
      {[['password', '비밀번호'], ['key', '키 파일'], ['command', '명령 직접 실행']].map(([key, label]) =>
        <button key={key} type="button" aria-pressed={method === key} onClick={() => { setMethod(key); setError(''); }}>{label}</button>)}
    </div>
    {method === 'password' && <label>서버 비밀번호<input name="password" type="password" autoComplete="off" autoFocus required /></label>}
    {method === 'key' && <>
      <label>SSH 개인 키 파일<input name="key" type="file" required /></label>
      <label>키 암호 (없으면 비워 두세요)<input name="passphrase" type="password" autoComplete="off" /></label>
    </>}
    {method === 'command' ? <>
      <p className="muted small">서버에 이미 접속해 있다면 이 명령을 실행한 뒤 다시 연결하세요.</p>
      <div className="ssh-command"><code>{command}</code>
        <button type="button" className="icon-button" aria-label="명령 복사" onClick={copy}><Copy size={17} /></button></div>
      {copied && <span className="small" role="status">복사했습니다.</span>}
      <button type="button" className="button primary" onClick={() => onLogin(null)}><RotateCw size={16} />다시 연결</button>
    </> : <>
      <p className="muted small">VOMP 접속 키를 등록하는 데 한 번만 쓰고 저장하지 않습니다.</p>
      {error && <div role="alert" className="error">{error}</div>}
      <button className="button primary">로그인하고 터미널 열기</button>
    </>}
  </form>;
}

// onReady를 주면 터미널 대신 서버 로그인까지만 진행하고 창을 넘긴다.
export default function TerminalWindow({ project, api, onClose, onChanged, onReady }) {
  const dialog = useRef(null);
  const screen = useRef(null);
  const [editing, setEditing] = useState(!project.ssh_host);
  const [attempt, setAttempt] = useState(0);
  const [status, setStatus] = useState('connecting');
  const [message, setMessage] = useState('');
  const [command, setCommand] = useState('');
  const [method, setMethod] = useState('password');
  const login = useRef(null);

  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);

  useEffect(() => {
    if (editing) return;
    let live = true;
    let socket;
    setStatus('connecting');
    setMessage('');
    const terminal = new Terminal({
      theme: THEME, fontSize: 13, cursorBlink: true, scrollback: 5000,
      fontFamily: '"SFMono-Regular", Menlo, Consolas, monospace',
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(screen.current);
    fit.fit();

    const send = (value) => {
      if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
    };
    // 긴 붙여넣기는 나눠서 보낸다.
    terminal.onData((data) => {
      for (let start = 0; start < data.length; start += 8192) send({ type: 'input', data: data.slice(start, start + 8192) });
    });
    terminal.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));
    const observer = new ResizeObserver(() => fit.fit());
    observer.observe(screen.current);

    function stop(kind, text) {
      if (!live) return;
      setStatus((current) => ['error', 'key', 'closed'].includes(current) ? current : kind);
      setMessage((current) => current || text);
    }

    api('/projects/' + project.id + '/terminal/ticket', { method: 'POST' }).then((access) => {
      if (!live) return;
      setCommand(access.command);
      socket = new WebSocket(access.url || window.location.origin.replace(/^http/, 'ws') + '/api/terminal');
      socket.binaryType = 'arraybuffer';
      socket.onopen = () => {
        send({ ...login.current, ticket: access.ticket, cols: terminal.cols, rows: terminal.rows });
        login.current = null;
      };
      socket.onmessage = ({ data }) => {
        if (!live) return;
        if (typeof data !== 'string') return terminal.write(new Uint8Array(data));
        const event = JSON.parse(data);
        if (event.type === 'ready') {
          if (onReady) return onReady();
          setStatus('ready');
          send({ type: 'resize', cols: terminal.cols, rows: terminal.rows });
          terminal.focus();
        } else stop(event.type, event.message);
      };
      socket.onclose = () => stop('closed', '터미널 연결이 끊어졌습니다.');
    }).catch((failure) => stop('error', explain(failure)));

    return () => {
      live = false;
      observer.disconnect();
      socket?.close();
      terminal.dispose();
    };
  }, [project.id, editing, attempt]);

  function retry(credentials) {
    login.current = credentials;
    setAttempt((value) => value + 1);
  }

  const stopped = ['error', 'closed'].includes(status);
  // Esc는 vim 같은 터미널 프로그램에서 쓰므로 창을 닫지 않는다.
  return <dialog ref={dialog} className={'dialog terminal-dialog' + (editing || onReady ? ' compact' : '')}
    onCancel={(event) => { event.preventDefault(); if (editing) onClose(); }} aria-labelledby="terminal-title">
    <div className="dialog-header">
      <h2 id="terminal-title"><TerminalIcon size={18} /> {onReady ? '서버 연결' : 'SSH 터미널'}
        {!editing && <small className="muted">{project.ssh_user}@{project.ssh_host}</small>}</h2>
      <div className="terminal-tools">
        {!editing && <button type="button" className="icon-button" aria-label="접속 정보 수정" onClick={() => setEditing(true)}><Settings2 size={18} /></button>}
        <button type="button" className="icon-button" aria-label="닫기" onClick={onClose}><X size={21} /></button>
      </div>
    </div>
    {editing ? <Setup forTraffic={Boolean(onReady)} project={project} api={api} onSaved={() => { onChanged(); setEditing(false); }} /> : <>
      {status === 'connecting' && <p className="muted small" role="status">서버에 연결하는 중입니다…</p>}
      {stopped && <div className="terminal-message" role="alert">
        <p>{message}</p>
        <button type="button" className="button primary" onClick={() => retry(null)}><RotateCw size={16} />다시 연결</button>
      </div>}
      {status === 'key' && <FirstLogin message={message} command={command} method={method} setMethod={setMethod} onLogin={retry} />}
      <div className={'terminal-screen' + (status === 'key' || onReady ? ' waiting' : '')} ref={screen} />
    </>}
  </dialog>;
}
