import React, { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  Activity, ArrowLeft, ArrowRight, ArrowUpRight, Box, Check, ChevronDown,
  CircleAlert, Clock3, Copy, FileText, Gauge, LayoutGrid, Link2, List, LogOut, Pencil, Plus, Radio,
  Search, Server, Settings2, Terminal, Trash2, Users, X,
} from 'lucide-react';
import './style.css';

const TerminalWindow = lazy(() => import('./terminal.jsx'));

const API_ORIGIN = (import.meta.env.VITE_API_ORIGIN || '').replace(/\/$/, '');
const SESSION_KEY = 'vomp-session:' + API_ORIGIN;

const STATUS = {
  up: ['정상', 'green'], down: ['접속 불가', 'red'],
  pending: ['확인 대기', 'gray'], blocked: ['확인 제한', 'amber'],
};
const DEPLOY = {
  success: ['배포 성공', 'green'], failed: ['배포 실패', 'red'], building: ['배포 중', 'amber'],
};
const METRICS = [
  { key: 'requests', label: '요청 수', unit: '건', icon: Activity },
  { key: 'error_rate', label: '5xx 오류율', unit: '%', icon: CircleAlert },
  { key: 'latency_ms', label: '평균 응답시간', unit: 'ms', icon: Gauge },
];

async function api(path, options = {}) {
  const headers = new Headers(options.headers);
  if (options.body) headers.set('Content-Type', 'application/json');
  if (API_ORIGIN) {
    const token = sessionStorage.getItem(SESSION_KEY);
    if (token) headers.set('Authorization', 'Bearer ' + token);
  }
  const response = await fetch(API_ORIGIN + '/api' + path, {
    ...options,
    credentials: API_ORIGIN ? 'omit' : 'same-origin',
    headers,
  });
  if (!response.ok) {
    const failure = await response.json().catch(() => ({}));
    const message = Array.isArray(failure.detail)
      ? failure.detail[0]?.msg?.replace('Value error, ', '')
      : failure.detail;
    throw Object.assign(new Error(message || '요청을 처리하지 못했습니다. 잠시 뒤 다시 시도하세요.'), {
      status: response.status,
    });
  }
  const data = await response.json();
  if (API_ORIGIN) {
    if (data.access_token) sessionStorage.setItem(SESSION_KEY, data.access_token);
    if (path === '/logout' || (path === '/session' && !data.name)) sessionStorage.removeItem(SESSION_KEY);
  }
  return data;
}

function useLive(path, interval = 5000) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [revision, refresh] = useState(0);

  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    let timer;
    let active = true;

    async function load() {
      try {
        const value = await api(path, { signal: controller.signal });
        if (active) {
          setData({ path, value });
          setError(null);
        }
      } catch (failure) {
        if (active) setError({ path, failure });
      } finally {
        if (active) timer = setTimeout(load, interval);
      }
    }

    load();
    return () => {
      active = false;
      clearTimeout(timer);
      controller.abort();
    };
  }, [path, interval, revision]);

  return {
    data: data?.path === path ? data.value : null,
    error: error?.path === path ? error.failure : null,
    refresh: () => refresh((value) => value + 1),
  };
}

function time(value, full = false) {
  if (!value) return '—';
  return new Intl.DateTimeFormat('ko-KR', full
    ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { hour: '2-digit', minute: '2-digit', hour12: false }).format(value * 1000);
}

function Logo() {
  return <span className="logo"><span className="logo-symbol"><Activity size={19} strokeWidth={2.5} /></span><span>VOMP<span className="logo-period">.</span></span></span>;
}

function Pill({ value, values = STATUS }) {
  const [text, color] = values[value] || ['정보 없음', 'gray'];
  return <span className={'pill ' + color}><i />{text}</span>;
}

function ErrorText({ message }) {
  return message && <div role="alert" className="error"><CircleAlert size={16} />{message}</div>;
}

function Auth({ session, onLogin }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [registration, setRegistration] = useState(() => window.location.hash === '#register');
  const setup = session.needs_setup;
  const registering = !setup && registration;

  useEffect(() => {
    function syncMode() {
      setRegistration(window.location.hash === '#register');
      setError('');
    }
    window.addEventListener('hashchange', syncMode);
    return () => window.removeEventListener('hashchange', syncMode);
  }, []);

  async function submit(event) {
    event.preventDefault();
    const body = Object.fromEntries(new FormData(event.currentTarget));
    setPending(true);
    setError('');
    try {
      onLogin(await api(setup ? '/setup' : registering ? '/register' : '/login', {
        method: 'POST', body: JSON.stringify(body),
      }));
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  return <div className="auth-page">
    <div className="auth-left">
      <Logo />
      <main className="auth-content">
        <span className="section-kicker"><Radio size={15} /> 프로젝트 운영 콘솔</span>
        <h1>{setup ? '운영 콘솔 시작하기' : registering ? '회원가입' : '다시 오신 것을 환영합니다'}</h1>
        <p>{setup ? 'VOMP에서 사용할 관리자 계정을 만드세요.' : registering ? '계정을 만들고 내 프로젝트를 등록하세요.' : '로그인하면 프로젝트 상태와 장애 기록을 볼 수 있어요.'}</p>
        <form key={registering ? 'register' : 'login'} onSubmit={submit} className="form">
          <label>계정 이름<input name="name" minLength={2} maxLength={48} autoComplete="username" placeholder="예: operator" required /></label>
          <label>비밀번호<input name="password" type="password" minLength={10} maxLength={128} autoComplete={setup || registering ? 'new-password' : 'current-password'} placeholder={setup || registering ? '10자 이상 입력' : '비밀번호 입력'} required /></label>
          {setup && session.requires_code && <label>초기 설정 코드<input name="setup_code" type="password" required /></label>}
          <ErrorText message={error} />
          <button className="button primary full" disabled={pending}>{pending ? '처리 중…' : setup ? '관리자 계정 만들기' : registering ? '회원가입' : '로그인'}<ArrowRight size={17} /></button>
        </form>
        {!setup && <div className="auth-switch">
          {registering ? <>이미 계정이 있나요? <a href="#login">로그인</a></> : <>처음 오셨나요? <a href="#register">회원가입</a></>}
        </div>}
      </main>
      <span className="auth-footer">VOMP / View of My Project</span>
    </div>
    <aside className="auth-visual" aria-hidden="true">
      <div className="visual-grid" />
      <div className="visual-copy"><span><Activity size={17} /> VOMP 운영 콘솔</span><strong>내 프로젝트의<br />운영 현황을 한눈에.</strong></div>
      <div className="orbit orbit-outer" /><div className="orbit orbit-middle" /><div className="orbit orbit-inner" />
      <div className="orbit-dot orbit-dot-first" /><div className="orbit-dot orbit-dot-second" />
      <div className="visual-signal"><Activity size={63} strokeWidth={1.4} /></div>
      <div className="visual-chip"><span /><Radio size={17} /> 상태 모니터링</div>
    </aside>
  </div>;
}

function Modal({ title, onClose, children }) {
  const dialog = useRef(null);
  useEffect(() => {
    const node = dialog.current;
    node.showModal();
    return () => node.close();
  }, []);
  return <dialog ref={dialog} className="dialog" onCancel={(event) => { event.preventDefault(); onClose(); }}
    aria-labelledby="dialog-title">
    <div className="dialog-header"><h2 id="dialog-title">{title}</h2><button type="button" className="icon-button" aria-label="닫기" onClick={onClose}><X size={21} /></button></div>
    {children}
  </dialog>;
}

function projectLabels(projects, field) {
  return [...new Set((projects || []).map((project) => project[field]).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'ko'));
}

function ProjectLabelFields({ project, projects }) {
  return <div className="form-pair">
    <label>카테고리<input name="category" maxLength={48} list="project-categories" defaultValue={project?.category || ''} placeholder="예: 웹 서비스" />
      <datalist id="project-categories">{projectLabels(projects, 'category').map((value) => <option key={value} value={value} />)}</datalist></label>
    <label>그룹<input name="group_name" maxLength={48} list="project-groups" defaultValue={project?.group_name || ''} placeholder="예: 개인 프로젝트" />
      <datalist id="project-groups">{projectLabels(projects, 'group_name').map((value) => <option key={value} value={value} />)}</datalist></label>
  </div>;
}

const LINK_LIMIT = 10;

function AboutFields({ project }) {
  const [links, setLinks] = useState(() => (project?.links?.length ? project.links : [{ label: '', url: '' }])
    .map((link, key) => ({ ...link, key })));
  const nextKey = useRef(links.length);

  return <>
    <label>설명<textarea name="description" rows={3} maxLength={2000} defaultValue={project?.description || ''}
      placeholder="어떤 프로젝트인지, 기억해 둘 내용을 적어 두세요." /></label>
    <fieldset className="link-fields"><legend>관련 링크</legend>
      {links.map((link) => <div className="link-row" key={link.key}>
        <input name="link_label" aria-label="링크 이름" maxLength={40} defaultValue={link.label} placeholder="이름 (선택)" />
        <input name="link_url" aria-label="링크 주소" maxLength={2048} inputMode="url" autoCapitalize="none" spellCheck={false}
          defaultValue={link.url} placeholder="github.com/..." />
        <button type="button" className="icon-button" aria-label="링크 빼기" onClick={() => setLinks(links.filter((item) => item !== link))}><X size={17} /></button>
      </div>)}
      {links.length < LINK_LIMIT && <button type="button" className="button secondary compact" onClick={() =>
        setLinks([...links, { label: '', url: '', key: nextKey.current++ }])}><Plus size={15} />링크 추가</button>}
    </fieldset>
  </>;
}

function readAbout(form) {
  const data = new FormData(form);
  const labels = data.getAll('link_label');
  return {
    description: data.get('description'),
    links: data.getAll('link_url').map((value, index) => ({ label: labels[index], url: value.trim() }))
      .filter((link) => link.url)
      .map((link) => ({ ...link, url: /^[a-z][a-z0-9+.-]*:/i.test(link.url) && !/^[^/]+:\d/.test(link.url) ? link.url : 'https://' + link.url })),
  };
}

function linkName(link) {
  if (link.label) return link.label;
  try {
    const url = new URL(link.url);
    return (url.hostname.replace(/^www\./, '') + url.pathname).replace(/\/$/, '');
  } catch {
    return link.url;
  }
}

function projectUrl(value) {
  const address = value.trim();
  return /^[a-z][a-z0-9+.-]*:/i.test(address) && !/^[^/:]+:\d+(?:[/?]|$)/.test(address)
    ? address : 'https://' + address;
}

function comparableUrl(value) {
  try {
    return new URL(projectUrl(value)).href;
  } catch {
    return null;
  }
}

function ProjectForm({ project, projects, onClose, onSaved }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [url, setUrl] = useState(project?.url || '');
  const duplicate = comparableUrl(url) && projects?.some((item) =>
    item.id !== project?.id && comparableUrl(item.url) === comparableUrl(url));

  async function submit(event) {
    event.preventDefault();
    const { link_label, link_url, ...fields } = Object.fromEntries(new FormData(event.currentTarget));
    const data = { ...fields, ...readAbout(event.currentTarget), url: projectUrl(url) };
    data.interval_seconds = Number(data.interval_seconds || 60);
    if (!project) data.ssh_port = Number(data.ssh_port || 22);
    setPending(true);
    setError('');
    try {
      if (!project && (data.description.trim() || data.links.length || data.category.trim() || data.group_name.trim())
          && !projects?.some((item) => Array.isArray(item.links))) {
        try {
          await api('/project-capabilities');
        } catch (failure) {
          if (failure.status !== 404 && failure.status !== 405) throw failure;
          throw new Error('현재 백엔드에서 설명, 링크, 분류 저장을 확인할 수 없습니다. 입력을 유지했습니다. 백엔드 업데이트 후 다시 저장하세요.');
        }
      }
      const saved = await api(project ? '/projects/' + project.id : '/projects', {
        method: project ? 'PATCH' : 'POST', body: JSON.stringify(data),
      });
      onSaved(saved);
    } catch (failure) {
      setError(project && (failure.status === 405 || failure.status === 501)
        ? '현재 백엔드에서는 통합 수정을 지원하지 않습니다. 입력을 유지했습니다. 백엔드 업데이트 후 다시 저장하세요.'
        : failure.message);
      setPending(false);
    }
  }

  const interval = <label>상태 확인 주기 (초)<input name="interval_seconds" type="number" min={5} max={3600} defaultValue={project?.interval_seconds ?? 60} /></label>;

  return <Modal title={project ? '프로젝트 수정' : '프로젝트 등록'} onClose={onClose}>
    <form className="form" onSubmit={submit}>
      <label>프로젝트 이름<input name="name" maxLength={80} defaultValue={project?.name} placeholder="예: 포트폴리오" autoFocus required /></label>
      <label>프로젝트 URL<input name="url" inputMode="url" autoCapitalize="none" spellCheck={false}
        placeholder="example.com" maxLength={2048} required value={url} onChange={(event) => setUrl(event.target.value)} /></label>
      {duplicate && <p className="notice small" role="status"><CircleAlert size={15} />이미 등록된 URL입니다. 그래도 저장할 수 있습니다.</p>}
      <AboutFields project={project} />
      <ProjectLabelFields project={project} projects={projects} />
      {project ? interval : <details className="ssh-fields"><summary>고급 설정</summary>
        {interval}
        <div className="form-pair"><label>SSH 호스트<input name="ssh_host" placeholder="server.example.com" /></label><label>SSH 계정<input name="ssh_user" placeholder="deploy" /></label></div>
        <label>SSH 포트<input name="ssh_port" type="number" min={1} max={65535} defaultValue={22} /></label>
      </details>}
      <ErrorText message={error} />
      <div className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>취소</button>
        <button className="button primary" disabled={pending}>{pending ? '저장 중…' : project ? '변경사항 저장' : '프로젝트 등록'}</button></div>
    </form>
  </Modal>;
}

// 목록은 같은 화면에 있으므로 위치를 짧게 표시한다. 작은 화면에서는 필요한 만큼만 이동한다.
function showProjects() {
  const panel = document.querySelector('.project-library');
  panel?.scrollIntoView({ block: 'nearest' });
  panel?.animate([{ borderColor: '#b9b7ff' }, { borderColor: '#b9b7ff', offset: 0.6 }, {}], 900);
}

function DeleteProject({ project, onClose, onDeleted }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function remove() {
    setPending(true);
    setError('');
    try {
      await api('/projects/' + project.id, { method: 'DELETE' });
      onDeleted();
    } catch (failure) {
      setError(failure.status === 405 ? '서버 업데이트가 아직 끝나지 않아 삭제할 수 없습니다.' : failure.message);
      setPending(false);
    }
  }

  return <Modal title="프로젝트 삭제" onClose={onClose}><div className="form">
    <p><strong>{project.name}</strong> 프로젝트를 삭제할까요?</p>
    <p className="muted small">장애 기록, 요청 로그, SSH 접속 정보도 함께 삭제되며 되돌릴 수 없습니다. 실제 사이트와 서버에는 영향이 없습니다.</p>
    <ErrorText message={error} />
    <div className="dialog-actions"><button className="button secondary" type="button" autoFocus onClick={onClose}>취소</button>
      <button className="button danger" type="button" disabled={pending} onClick={remove}>{pending ? '삭제 중…' : '삭제'}</button></div>
  </div></Modal>;
}

function ProjectLinks({ links }) {
  if (!links?.length) return null;
  return <ul className="about-links">{links.map((link, index) => <li key={index}>
    <a href={link.url} target="_blank" rel="noreferrer" title={link.url}><Link2 size={14} /><span>{linkName(link)}</span></a>
  </li>)}</ul>;
}

function Dashboard({ projects, error, onAdd, onOpen, search }) {
  const [filter, setFilter] = useState('all');
  const [category, setCategory] = useState('');
  const [group, setGroup] = useState('');
  const categories = projectLabels(projects, 'category');
  const groups = projectLabels(projects, 'group_name');
  const activeCategory = categories.includes(category) ? category : '';
  const activeGroup = groups.includes(group) ? group : '';
  const term = search.trim().toLocaleLowerCase();
  const visible = projects?.filter((project) =>
    (!term || [project.name, project.description, project.url].some((value) => value?.toLocaleLowerCase().includes(term))) &&
    (!activeCategory || project.category === activeCategory) &&
    (!activeGroup || project.group_name === activeGroup) &&
    (filter === 'all' || project.status === filter || (filter === 'pending' && project.status === 'blocked')))
    .sort((first, second) => Number(second.status === 'down') - Number(first.status === 'down'));

  return <section className="panel project-library" aria-labelledby="projects-title">
    <div className="page-heading"><div><h1 id="projects-title">내 프로젝트</h1>
      <p>{projects ? `프로젝트 ${projects.length}개 · 접속 불가 ${projects.filter(({ status }) => status === 'down').length}개` : '프로젝트 목록'}</p></div>
      <button className="button primary" onClick={onAdd}><Plus size={17} />프로젝트 등록</button>
    </div>
    <ErrorText message={error?.message} />
    {projects?.length > 0 && <div className="library-filters">
      <div className="filters" aria-label="상태 필터">
        {[['all', '전체'], ['up', '정상'], ['down', '접속 불가'], ['pending', '대기·제한']].map(([key, label]) =>
          <button key={key} onClick={() => setFilter(key)} aria-pressed={filter === key}>{label}</button>)}
      </div>
      {(categories.length > 0 || groups.length > 0) && <div className="classification-filters">
        {categories.length > 0 && <select aria-label="카테고리" value={activeCategory} onChange={(event) => setCategory(event.target.value)}>
          <option value="">전체 카테고리</option>{categories.map((value) => <option key={value}>{value}</option>)}
        </select>}
        {groups.length > 0 && <select aria-label="그룹" value={activeGroup} onChange={(event) => setGroup(event.target.value)}>
          <option value="">전체 그룹</option>{groups.map((value) => <option key={value}>{value}</option>)}
        </select>}
      </div>}
    </div>}
    {projects === null && !error && <p className="empty">프로젝트를 불러오는 중입니다.</p>}
    {projects?.length === 0 && <div className="empty"><span className="empty-icon"><Box size={28} strokeWidth={1.6} /></span>
      <h3>첫 프로젝트를 등록하세요</h3><p>이름과 URL을 입력하면 접속 상태 확인이 시작됩니다.</p></div>}
    {projects?.length > 0 && visible.length === 0 && <p className="empty">선택한 조건에 맞는 프로젝트가 없습니다.</p>}
    {visible?.length > 0 && <ul className="library-list">{visible.map((project) => <li key={project.id}>
      <div className="library-row">
        <button className="project-link" onClick={() => onOpen(project.id)}>
          <span className="project-icon"><Server size={19} /></span>
          <span><strong>{project.name}</strong><small>{project.url}</small></span>
        </button>
        <Pill value={project.status} />
      </div>
      <div className="library-about">
        {project.description && <p title={project.description}>{project.description}</p>}
        <ProjectTags project={project} />
        <ProjectLinks links={project.links} />
      </div>
    </li>)}</ul>}
  </section>;
}

function ProjectTags({ project }) {
  if (!project.category && !project.group_name) return null;
  return <span className="project-tags">
    {project.category && <span title="카테고리">{project.category}</span>}
    {project.group_name && <span className="group-tag" title="그룹">{project.group_name}</span>}
  </span>;
}

function CopyButton({ value, label = '복사' }) {
  const [result, setResult] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setResult('복사됨');
    } catch {
      setResult('복사 실패');
    }
  }
  return <button className="button secondary compact" onClick={copy}>
    {result === '복사됨' ? <Check size={15} /> : <Copy size={15} />}{result || label}
  </button>;
}

function isVercelProject(project) {
  if (project.traffic_provider === 'vercel') return true;
  try {
    return new URL(project.url).hostname.replace(/\.$/, '').endsWith('.vercel.app');
  } catch {
    return false;
  }
}

function Collector({ project, source, onClose, onChanged, onBackendSaved, onLogin }) {
  const [key, setKey] = useState('');
  const [vercelEndpoint, setVercelEndpoint] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function request(method, path, done) {
    setError('');
    setPending(true);
    try {
      done(await api('/projects/' + project.id + path, { method }));
      onChanged();
    } catch (failure) {
      setError(failure.message);
    } finally {
      setPending(false);
    }
  }

  const endpoint = (API_ORIGIN || window.location.origin) + '/api/ingest/' + project.id;
  if (isVercelProject(project) && source !== 'server') return <Modal title="Vercel 트래픽 연결" onClose={onClose}>
    <div className="form">
      <p>Vercel 요청 로그를 VOMP로 보내면 요청 수와 5xx 오류율이 표시됩니다.</p>
      <p className="muted small">Vercel Log Drains는 Pro·Enterprise에서 제공됩니다. Hobby에서는 앱 코드에서 직접 수집 API로 기록을 보낼 수 있습니다.</p>
      {key ? <div className="key-result">
        <label>앱에서 직접 전송할 수집 API 주소<input value={endpoint} readOnly /></label>
        {vercelEndpoint && <label>Log Drain 주소<input value={vercelEndpoint} readOnly /></label>}
        <label>인증 헤더<input value={'Authorization: Bearer ' + key} type="password" readOnly /></label>
        <CopyButton value={'Authorization: Bearer ' + key} label="인증 헤더 복사" />
        <p className="muted small">주소에 인증값을 붙이지 말고 전송 설정의 헤더로 추가하세요.</p>
      </div> : <button className="button primary" type="button" disabled={pending} onClick={() => request('POST', '/collector', (result) => {
        setKey(result.key);
        setVercelEndpoint(result.vercel_endpoint || '');
      })}>{project.agent_state === 'unconfigured' ? '수집 키 발급' : '수집 키 재발급'}</button>}
      <ErrorText message={error} />
      <div className="dialog-actions"><button className="button secondary" onClick={onClose}>닫기</button></div>
    </div>
  </Modal>;

  return <Modal title="트래픽 설정" onClose={onClose}>
    <div className="form">
      {project.traffic_enabled ? <>
        <p>{project.ssh_host} 서버의 {project.traffic_kind} 접속 기록을 읽고 있습니다.</p>
        {project.traffic_kind === 'Nginx' || project.traffic_kind === 'Apache'
          ? <p className="muted small">{project.traffic_kind} 기본 기록에는 응답시간이 없어 요청 수와 오류율만 표시될 수 있습니다.</p> : null}
        <button className="button secondary" type="button" disabled={pending} onClick={() => request('DELETE', '/traffic', onClose)}>트래픽 연결 끊기</button>
      </> : project.backend_url ? <>
        <p>백엔드 트래픽 수집이 꺼져 있습니다.</p>
        <button className="button secondary" type="button" onClick={onLogin}>트래픽 연결</button>
      </> : <p className="muted">직접 만든 수집 프로그램에서 기록을 보낼 때만 아래 설정이 필요합니다.</p>}
      <details className="ssh-fields" open={Boolean(project.backend_url)}><summary>백엔드 서버 주소</summary>
        <BackendForm project={project} onSaved={onBackendSaved} />
      </details>
      <details className="ssh-fields"><summary>수집 API 직접 사용 (고급)</summary>
        <label>수집 API 주소<input value={endpoint} readOnly onFocus={(event) => event.target.select()} /></label>
        {key ? <div className="key-result"><label>수집 키<input value={key} readOnly onFocus={(event) => event.target.select()} /></label>
          <CopyButton value={key} /><p className="muted small">이 창을 닫기 전에 키를 보관하세요.</p></div>
          : <button className="button secondary" type="button" disabled={pending} onClick={() => request('POST', '/collector', (result) => setKey(result.key))}>수집 키 발급</button>}
      </details>
      <ErrorText message={error} />
      <div className="dialog-actions"><button className="button secondary" onClick={onClose}>닫기</button></div>
    </div>
  </Modal>;
}

// 세로축의 가운데 눈금도 정수가 되는 값으로 올린다.
function axisMax(value) {
  const scale = 10 ** Math.floor(Math.log10(Math.max(value, 1)));
  return [2, 4, 6, 10, 20].map((step) => step * scale).find((step) => step >= value);
}

function TrafficChart({ series, metric, selected, onSelect, unit, label }) {
  const [hovered, setHovered] = useState(null);
  const values = series.map((item) => item[metric]);
  const hasData = values.some((value) => value != null);
  const max = axisMax(Math.max(0, ...values));
  const y = (value) => 100 - value / max * 100;
  // 기록이 없는 구간은 0으로 잇지 않고 선을 끊는다.
  const lines = [];
  values.forEach((value, index) => {
    if (value == null) return;
    if (index && values[index - 1] != null) lines.at(-1).push(index);
    else lines.push([index]);
  });
  const points = (line) => line.map((index) => (index + 0.5) + ',' + y(values[index])).join(' ');
  const shown = hovered != null && series[hovered];

  return <div className="chart">
    <div className="chart-main">
      <div className="chart-axis" aria-hidden="true"><span>{max.toLocaleString()}</span><span>{(max / 2).toLocaleString()}</span><span>0</span></div>
      <div className="chart-plot" onPointerLeave={() => setHovered(null)}>
        {!hasData && <span className="chart-message">이 기간에 표시할 지표가 없습니다.</span>}
        <svg className="chart-line" viewBox={'0 0 ' + series.length + ' 100'} preserveAspectRatio="none" aria-hidden="true">
          {lines.filter((line) => line.length > 1).map((line) => <g key={line[0]}>
            <polygon points={(line[0] + 0.5) + ',100 ' + points(line) + ' ' + (line.at(-1) + 0.5) + ',100'} />
            {line.at(-1) === series.length - 1 ? <>
              <polyline points={points(line.slice(0, -1))} />
              <polyline className="chart-counting" points={points(line.slice(-2))} />
            </> : <polyline points={points(line)} />}
          </g>)}
        </svg>
        <div className="chart-columns">
          {series.map((item, index) => {
            const value = values[index];
            const active = selected?.start === item.start;
            const alone = value != null && values[index - 1] == null && values[index + 1] == null;
            const text = time(item.start) + ' · ' + (value == null ? '지표 없음' : value.toLocaleString() + unit);
            return <button key={item.start} type="button" className={'chart-column' + (active ? ' selected' : '')}
              aria-pressed={onSelect ? active : undefined} tabIndex={onSelect ? undefined : -1}
              aria-label={text + (onSelect ? ', 로그 보기' : '')}
              onPointerEnter={() => setHovered(index)} onFocus={() => setHovered(index)} onBlur={() => setHovered(null)}
              onClick={onSelect ? () => onSelect(item) : undefined}>
              {value != null && (alone || active || hovered === index) && <span className="chart-dot" style={{ top: y(value) + '%' }} />}
            </button>;
          })}
        </div>
        {shown && <div className="chart-tip" aria-hidden="true"
          style={hovered < series.length / 2 ? { left: (hovered + 1) / series.length * 100 + '%' } : { right: (1 - hovered / series.length) * 100 + '%' }}>
          <strong>{values[hovered] == null ? '지표 없음' : values[hovered].toLocaleString() + ' ' + unit}</strong>
          <span>{time(shown.start)}–{time(shown.end)} {label}{hovered === series.length - 1 && ' (집계 중)'}</span>
        </div>}
      </div>
    </div>
    <div className="chart-time" aria-hidden="true">{[0, 0.25, 0.5, 0.75, 1].map((part) =>
      <span key={part}>{time(series[Math.round((series.length - 1) * part)]?.start)}</span>)}</div>
  </div>;
}

function TopRoutes({ routes }) {
  if (!routes?.length) return null;
  return <div className="top-routes">
    <h3>요청이 많은 경로</h3>
    <div className="table-scroll"><table className="logs-table"><thead><tr>
      <th>경로</th><th>요청 수</th><th>5xx</th><th>평균 응답시간</th></tr></thead>
      <tbody>{routes.map((item) => <tr key={item.method + item.route}>
        <td><code>{item.method} {item.route}</code></td><td className="tabular">{item.requests.toLocaleString()}건</td>
        <td className={'tabular' + (item.errors ? ' text-danger' : '')}>{item.errors.toLocaleString()}건</td>
        <td className="tabular">{item.latency_ms == null ? '—' : item.latency_ms.toLocaleString() + ' ms'}</td></tr>)}</tbody></table></div>
  </div>;
}

// 사이트와 따로 운영하는 백엔드 서버의 주소를 저장하고 연결한다.
function BackendForm({ project, onSaved }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function save(url) {
    setPending(true);
    setError('');
    try {
      onSaved(await api('/projects/' + project.id + '/backend', { method: 'PUT', body: JSON.stringify({ url }) }));
    } catch (failure) {
      setError(failure.status === 404 && failure.message === 'Not Found'
        ? '서버 업데이트가 아직 끝나지 않아 백엔드 주소를 저장할 수 없습니다.' : failure.message);
    } finally {
      setPending(false);
    }
  }

  return <form className="form backend-form" onSubmit={(event) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('backend').trim();
    if (value) save(projectUrl(value));
    else setError('백엔드 주소를 입력하세요.');
  }}>
    <label>백엔드 주소<input name="backend" inputMode="url" autoCapitalize="none" spellCheck={false} maxLength={2048}
      placeholder="api.example.com" defaultValue={project.backend_url || ''} required /></label>
    <p className="muted small">API 요청을 받는 주소를 입력하세요. 서버에 SSH로 접속해 Nginx·Apache·Caddy 접속 기록을 읽습니다. Caddy에 접속 기록이 꺼져 있으면 실행 중인 설정에서 켭니다.</p>
    <ErrorText message={error} />
    <div className="traffic-actions"><button className="button primary" disabled={pending}>{pending ? '연결 중…' : project.backend_url ? '주소 저장하고 연결' : '백엔드 연결'}</button>
      {project.backend_url && <button type="button" className="button secondary" disabled={pending} onClick={() => save('')}>주소 지우기</button>}</div>
  </form>;
}

function Logs({ projectId, selected, source }) {
  const [errorsOnly, setErrorsOnly] = useState(false);
  const path = selected ? '/projects/' + projectId + '/logs?start=' + selected.start + '&end=' + selected.end
    + '&source=' + source + (errorsOnly ? '&errors=true' : '') : null;
  const { data, error } = useLive(path, 4000);
  return <section className="panel detail-panel logs-panel" aria-labelledby="logs-title">
    <div className="section-heading"><h2 id="logs-title"><Terminal size={18} /> 요청 로그</h2>
      {selected && <div className="traffic-actions"><span className="muted small">{time(selected.start, true)} – {time(selected.end)}</span>
        <div className="filters" aria-label="로그 종류">{[[false, '전체'], [true, '5xx만']].map(([value, label]) =>
          <button key={label} aria-pressed={errorsOnly === value} onClick={() => setErrorsOnly(value)}>{label}</button>)}</div></div>}</div>
    <ErrorText message={error?.message} />
    {!selected && <p className="muted panel-message">차트에서 시간대를 선택하면 해당 구간의 로그가 표시됩니다.</p>}
    {selected && !error && !data && <p className="muted panel-message">로그를 불러오는 중입니다.</p>}
    {data?.length === 0 && <p className="muted panel-message">{errorsOnly ? '선택한 시간대에 5xx 오류가 없습니다.' : '선택한 시간대에 저장된 요청 로그가 없습니다.'}</p>}
    {data?.length > 0 && <div className="table-scroll"><table className="logs-table"><thead><tr>
      <th>시간</th><th>요청</th><th>HTTP 상태</th><th>응답시간</th></tr></thead>
      <tbody>{data.map((log, index) => <tr key={index}><td className="muted tabular">{time(log.occurred_at, true)}</td>
        <td><code>{log.method} {log.route}</code></td><td><span className={log.status >= 500 ? 'text-danger' : ''}>{log.status}</span></td>
        <td className="tabular">{log.duration_ms == null ? '—' : log.duration_ms.toLocaleString() + ' ms'}</td></tr>)}</tbody></table></div>}
  </section>;
}

// 고른 기간 전체의 요청 수, 오류율, 평균 응답시간을 구한다.
function summarize(series) {
  const measured = series.filter((item) => item.requests !== null);
  if (!measured.length) return null;
  const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);
  const requests = sum(measured, (item) => item.requests);
  const timed = measured.filter((item) => item.latency_ms !== null);
  return {
    requests,
    error_rate: requests ? Math.round(sum(measured, (item) => item.requests * (item.error_rate || 0)) / requests * 100) / 100 : null,
    latency_ms: timed.length ? Math.round(sum(timed, (item) => item.requests * item.latency_ms) / sum(timed, (item) => item.requests)) : null,
  };
}

function Detail({ id, projects, onBack, onChange }) {
  const [windowSize, setWindowSize] = useState(60);
  const [metric, setMetric] = useState('requests');
  const [selected, setSelected] = useState(null);
  const [modal, setModal] = useState('');
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [trafficError, setTrafficError] = useState('');
  const [view, setView] = useState('');
  const [serverProject, setServerProject] = useState(null);
  const live = useLive('/projects/' + id + '?window=' + windowSize + (view && '&source=' + view), 4000);
  const { error, refresh } = live;
  // 조회 기간을 바꾸는 동안 이전 화면을 유지해야 펼쳐 둔 트래픽 칸이 닫히지 않는다.
  const latest = useRef(null);
  if (live.data) latest.current = live.data;
  const data = latest.current?.project.id === id ? latest.current : null;

  if (!data) return <>
    <button className="back-link" onClick={onBack}><ArrowLeft size={17} /> 운영 현황</button>
    {error ? <ErrorText message={error.message} /> : <p className="muted">프로젝트를 불러오는 중입니다.</p>}
  </>;

  const project = data.project;
  const isVercel = isVercelProject(project);
  const hosted = project.traffic_discovery === 'hosted';
  const base = API_ORIGIN || window.location.origin;
  const snippet = '<script defer src="' + base + '/api/page-view.js" data-vomp-project="' + project.id
    + '" referrerpolicy="no-referrer"></script>';
  const activeMetric = METRICS.find((item) => item.key === metric);
  const current = summarize(data.series);
  const duration = windowSize === 15 ? '30초' : windowSize === 60 ? '2분' : '12분';
  const sourceMessage = trafficError || project.traffic_message;
  const source = data.source || (hosted || isVercel ? 'web' : 'server');
  const separate = hosted || isVercel;  // 화면과 서버가 따로 있는 프로젝트
  const onServer = source === 'server';
  const showServerTraffic = onServer ? !separate || project.backend_url : !hosted || project.agent_seen_at || current;

  function changed() {
    refresh();
    onChange();
  }

  function backendSaved(saved) {
    changed();
    setSelected(null);
    setTrafficError('');
    setView(saved.backend_url || !separate ? 'server' : 'web');
    setServerProject(saved);
    // 이미 접속해 본 서버면 바로 연결된다. 처음 쓰는 서버만 로그인 창을 연다.
    setModal(saved.backend_url && !saved.traffic_enabled ? 'server' : '');
  }

  async function startTraffic() {
    setModal('');
    setTrafficError('');
    setConnecting(true);
    try {
      await api('/projects/' + id + '/traffic', { method: 'POST' });
      changed();
    } catch (failure) {
      setTrafficError(failure.status === 404 && failure.message === 'Not Found'
        ? '서버 업데이트가 아직 끝나지 않아 트래픽을 연결할 수 없습니다.' : failure.message);
    } finally {
      setConnecting(false);
    }
  }

  return <><div className="detail-view"><div className="detail-top">
    <button className="back-link" onClick={onBack}><ArrowLeft size={17} /> 운영 현황</button>
    <div className="page-heading detail-heading"><div>
      <div className="title-row"><h1>{project.name}</h1><Pill value={project.status} /></div>
      <a href={project.url} target="_blank" rel="noreferrer" className="project-url">{project.url}<ArrowUpRight size={14} /></a>
      <ProjectTags project={project} />
      </div><div className="detail-actions">
        <button className="button secondary" onClick={() => setModal('edit')}><Pencil size={17} />프로젝트 수정</button>
        <button className="button secondary delete-button" aria-label="프로젝트 삭제" title="프로젝트 삭제" onClick={() => setModal('delete')}><Trash2 size={17} /></button>
      </div>
    </div>
    <ErrorText message={error?.message || project.check_message} />
    {notice && <p className="notice" role="status"><Check size={16} />{notice}</p>}
    </div>
    <section className="panel detail-panel about-panel">
      <div className="section-heading"><h2><FileText size={19} /> 프로젝트 소개</h2></div>
      <div className="about-body">
        {project.description && <p>{project.description}</p>}
        <ProjectLinks links={project.links} />
        {!project.description && !project.links?.length && <p className="muted">등록된 설명이나 관련 링크가 없습니다.</p>}
      </div>
    </section>
    <section className="project-health" aria-labelledby="project-health-title">
    <h2 id="project-health-title">접속 상태</h2><div className="detail-meta">
      <div><span>마지막 접속 확인</span><strong>{time(project.last_checked, true)}</strong></div>
      <div><span>HTTP 상태</span><strong>{project.http_code ?? '—'}{project.response_ms != null && <small> / {project.response_ms} ms</small>}</strong></div>
      <div><span>최근 배포</span><Pill value={project.deploy_status} values={DEPLOY} /></div>
      <div><span>상태 확인 주기</span><strong>{project.interval_seconds}초</strong></div>
    </div></section>
      <section className="panel detail-panel incidents-panel"><div className="section-heading"><h2><Clock3 size={19} /> 장애·복구 기록</h2></div>
        {!data.incidents.length ? <p className="muted panel-message">기록된 장애가 없습니다.</p> : <ul className="incidents">
          {data.incidents.map((incident) => <li key={incident.id ?? incident.started_at}>
            <span className="status-dot red" /><div><strong>{time(incident.started_at, true)} 발생</strong>
              <small>{incident.resolved_at ? time(incident.resolved_at, true) + (incident.end_reason === 'address_changed' ? ' 주소 변경으로 종료' : ' 복구') : '장애 진행 중'}</small></div>
          </li>)}
        </ul>}
      </section>
      <section className="panel detail-panel ssh-panel"><div className="section-heading"><h2><Terminal size={19} /> SSH 접속</h2></div>
        <div className="terminal-actions">
          <button className="button primary" onClick={() => setModal('terminal')}><Terminal size={17} />SSH 터미널 열기</button>
          {project.ssh_host && <span className="muted small">{project.ssh_user}@{project.ssh_host}</span>}
        </div>
      </section>
    <details className="panel detail-panel traffic-fold">
      <summary><Activity size={19} /> 트래픽 보기
        {project.recent_requests != null && <span className="muted small">최근 1시간 요청 {project.recent_requests.toLocaleString()}건</span>}
        {project.recent_visits != null && <span className="muted small">최근 1시간 브라우저 방문 {project.recent_visits.toLocaleString()}회</span>}
        <ChevronDown size={18} className="traffic-chevron" />
      </summary>
    <section className="panel detail-panel traffic-panel" aria-labelledby="traffic-title">
      <div className="section-heading"><h2 id="traffic-title"><Activity size={19} /> 트래픽</h2>
        <div className="traffic-actions">
          <span className={'pill ' + (project.agent_state === 'live' ? 'green' : 'gray')}><i />
            {project.agent_state === 'live' ? '수집 중' : isVercel && !onServer ? (project.agent_seen_at ? '최근 로그 수신 ' + time(project.agent_seen_at) : 'Vercel 로그 대기') : project.agent_state === 'offline' ? '수집 신호 없음' : '수집기 미연결'}</span>
          <button className="button secondary compact" onClick={() => setModal('collector')}><Settings2 size={15} />트래픽 설정</button>
        </div>
      </div>
      {separate && <div className="filters source-tabs" aria-label="트래픽 종류">{[['web', '웹사이트'], ['server', '백엔드 서버']].map(([key, label]) =>
        <button key={key} aria-pressed={(view || source) === key} onClick={() => { setSelected(null); setView(key); }}>{label}</button>)}</div>}
      {onServer && separate && !project.backend_url && <BackendForm project={project} onSaved={backendSaved} />}
      {onServer && project.backend_url && <p className="muted small backend-address"><Server size={14} />{project.backend_url}</p>}
      {(!onServer || showServerTraffic) && <div className="chart-toolbar"><span className="muted small">{duration} 단위</span>
        <div className="filters" aria-label="조회 기간">{[[15, '15분'], [60, '1시간'], [360, '6시간']].map(([size, label]) =>
          <button key={size} aria-pressed={windowSize === size} onClick={() => { setSelected(null); setWindowSize(size); }}>{label}</button>)}</div>
      </div>}
      {showServerTraffic && <><div className="metric-tabs" aria-label="트래픽 지표">
        {METRICS.map(({ key, label, unit, icon: Icon }) => <button key={key} onClick={() => setMetric(key)} aria-pressed={metric === key}>
          <span><Icon size={16} />{label}</span><strong>{current?.[key] != null ? current[key].toLocaleString() + ' ' + unit : '—'}</strong>
        </button>)}
      </div>
      {onServer && <ErrorText message={sourceMessage} />}
      {onServer && project.traffic_scope === 'server' && <p className="muted small">서버 전체 요청 · 이 기록에서 사이트별 요청을 구분할 수 없습니다.</p>}
      {onServer && project.traffic_scope === 'domain' && <p className="muted small">등록한 도메인의 서버 요청</p>}
      {onServer && Boolean(project.traffic_enabled) && sourceMessage?.match(/다시 로그인|SSH 서버에 연결|서버 주소를 찾지/) &&
        <button className="button secondary compact" onClick={() => setModal('server')}>SSH 다시 로그인</button>}
      {isVercel && !onServer && !hosted && !project.agent_seen_at && !current ? <div className="traffic-empty">
        <p>Vercel에서 아직 요청 로그를 받지 못했습니다.</p>
        <button className="button primary" onClick={() => setModal('collector')}><Activity size={17} />Vercel 트래픽 설정</button>
        <small className="muted">위의 HTTP 상태는 VOMP가 보낸 접속 확인 요청의 결과입니다.</small>
      </div> :
      onServer && project.agent_state === 'unconfigured' ? <div className="traffic-empty">
        <p>{project.backend_url ? '백엔드 서버에 한 번 로그인하면 접속 기록을 읽기 시작합니다.' : project.traffic_discovery === 'cdn' ? 'CDN 뒤에 있는 원본 서버 주소를 입력하세요.'
          : project.traffic_discovery === 'unavailable' ? '사이트의 서버 주소를 확인할 수 없습니다. 실제 서버 주소를 입력하세요.'
          : project.traffic_address ? '찾은 서버에 한 번 로그인하면 접속 기록을 읽기 시작합니다.'
          : '서버의 접속 기록을 읽으려면 SSH 서버에 로그인하세요.'}</p>
        <button className="button primary" disabled={connecting} onClick={() => setModal('server')}><Activity size={17} />{connecting ? '서버 확인 중…' : '트래픽 연결'}</button>
        <small className="muted">Nginx·Apache·Caddy 서버를 지원합니다. Caddy는 실행 중인 설정에서 접속 기록을 켭니다.</small>
      </div> : <><TrafficChart series={data.series} metric={metric} unit={activeMetric.unit} label={activeMetric.label} selected={selected} onSelect={setSelected} />
        <TopRoutes routes={data.routes} /></>}</>}
      {hosted && !onServer && <div className="browser-traffic">
        <h3>브라우저 페이지 방문</h3>
        <p className="muted small">사이트의 HTML에 이 스크립트를 넣으세요. 이 방문 수는 브라우저가 보낸 값이라 위조될 수 있습니다.</p>
        <div className="visit-snippet"><input aria-label="방문 수집 스크립트" readOnly value={snippet} onFocus={(event) => event.target.select()} />
          <CopyButton value={snippet} label="스크립트 복사" /></div>
        {project.recent_visits != null ? <p>최근 1시간 {project.recent_visits.toLocaleString()}회</p>
          : <p className="muted small">아직 페이지 방문 신호를 받지 못했습니다.</p>}
        {data.visit_series?.some((item) => item.requests != null) && <TrafficChart series={data.visit_series}
          metric="requests" unit="회" label="방문" selected={null} />}
      </div>}
    </section>
    {showServerTraffic && <Logs projectId={id} selected={selected} source={source} />}

    </details></div>
    {modal === 'edit' && <ProjectForm project={project} projects={projects} onClose={() => setModal('')} onSaved={() => {
      changed(); setModal(''); setNotice('프로젝트를 저장했습니다.'); setSelected(null);
    }} />}
    {modal === 'server' && <Suspense fallback={null}><TerminalWindow project={serverProject || project} api={api} onClose={() => { setModal(''); setServerProject(null); }} onChanged={() => { setServerProject(null); changed(); }} onReady={startTraffic} /></Suspense>}
    {modal === 'terminal' && <Suspense fallback={null}><TerminalWindow project={project} api={api} onClose={() => setModal('')} onChanged={changed} /></Suspense>}
    {modal === 'delete' && <DeleteProject project={project} onClose={() => setModal('')} onDeleted={() => { onChange(); onBack(); }} />}
    {modal === 'collector' && <Collector project={project} source={source} onClose={() => setModal('')} onChanged={changed}
      onBackendSaved={backendSaved} onLogin={() => setModal('server')} />}
  </>;
}

function Pager({ offset, hasMore, onChange }) {
  if (!offset && !hasMore) return null;
  return <div className="pager">
    <button className="button secondary compact" disabled={!offset} onClick={() => onChange(offset - 25)}>이전</button>
    <span className="muted small">{offset / 25 + 1} 페이지</span>
    <button className="button secondary compact" disabled={!hasMore} onClick={() => onChange(offset + 25)}>다음</button>
  </div>;
}

function AdminConsole() {
  const [filter, setFilter] = useState('');
  const [userOffset, setUserOffset] = useState(0);
  const [selected, setSelected] = useState(null);
  const [projectOffset, setProjectOffset] = useState(0);
  const users = useLive('/admin/users?' + new URLSearchParams({ q: filter, offset: userOffset }), 15000);
  const owned = useLive(selected ? '/admin/users/' + selected.id + '/projects?offset=' + projectOffset : null, 10000);

  function search(event) {
    event.preventDefault();
    setFilter(new FormData(event.currentTarget).get('q').trim());
    setUserOffset(0);
    setSelected(null);
    setProjectOffset(0);
  }

  return <>
    <div className="page-heading"><div><h1>회원 관리</h1><p>가입한 회원과 회원별로 등록된 프로젝트를 확인하세요.</p></div></div>
    <section className="panel detail-panel admin-panel" aria-labelledby="members-heading">
      <div className="section-heading"><h2 id="members-heading"><Users size={19} /> 회원 목록</h2>
        <form className="admin-search" onSubmit={search}>
          <input type="search" name="q" aria-label="계정 이름 검색" placeholder="계정 이름 검색" maxLength={48} />
          <button className="button secondary compact">검색</button>
        </form>
      </div>
      <ErrorText message={users.error?.message} />
      {!users.data && !users.error && <p className="muted panel-message">회원을 불러오는 중입니다.</p>}
      {users.data?.users.length === 0 && <p className="muted panel-message">검색 조건에 맞는 회원이 없습니다.</p>}
      {users.data?.users.length > 0 && <div className="table-scroll"><table>
        <thead><tr><th>계정 이름</th><th>권한</th><th>가입 시각</th><th>등록 프로젝트</th></tr></thead>
        <tbody>{users.data.users.map((user) => <tr key={user.id}>
          <td><strong>{user.name}</strong></td><td>{user.role === 'admin' ? '관리자' : '회원'}</td>
          <td className="muted tabular">{time(user.created_at, true)}</td>
          <td><button className="button secondary compact" aria-label={user.name + ' 프로젝트 보기'}
            aria-pressed={selected?.id === user.id} onClick={() => { setSelected(user); setProjectOffset(0); }}>
            {user.project_count}개 보기
          </button></td>
        </tr>)}</tbody>
      </table></div>}
      <Pager offset={userOffset} hasMore={users.data?.has_more} onChange={setUserOffset} />
    </section>
    {selected && <section className="panel detail-panel admin-panel" aria-labelledby="member-projects-heading">
      <div className="section-heading"><h2 id="member-projects-heading"><Server size={19} />{selected.name}의 프로젝트</h2></div>
      <ErrorText message={owned.error?.message} />
      {!owned.data && !owned.error && <p className="muted panel-message">프로젝트를 불러오는 중입니다.</p>}
      {owned.data?.projects.length === 0 && <p className="muted panel-message">등록한 프로젝트가 없습니다.</p>}
      {owned.data?.projects.length > 0 && <div className="table-scroll"><table>
        <thead><tr><th>프로젝트</th><th>분류</th><th>접속 상태</th><th>등록 시각</th></tr></thead>
        <tbody>{owned.data.projects.map((project) => <tr key={project.id}>
          <td><div className="admin-project"><strong>{project.name}</strong><small className="muted">{project.url}</small></div></td>
          <td>{project.category || project.group_name ? <ProjectTags project={project} /> : '—'}</td>
          <td><Pill value={project.status} /></td><td className="muted tabular">{time(project.created_at, true)}</td>
        </tr>)}</tbody>
      </table></div>}
      <Pager offset={projectOffset} hasMore={owned.data?.has_more} onChange={setProjectOffset} />
    </section>}
  </>;
}

function readRoute() {
  if (window.location.hash === '#admin') return 'admin';
  return window.location.hash.match(/^#project\/([a-f0-9]{16})$/)?.[1] || null;
}

function Console({ name, role, onLogout }) {
  const [route, setRoute] = useState(readRoute);
  const isAdmin = role === 'admin';
  const adminView = isAdmin && route === 'admin';
  const projectId = route === 'admin' ? null : route;
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  const [signOutError, setSignOutError] = useState('');
  const { data, error, refresh } = useLive('/projects');

  useEffect(() => {
    const sync = () => setRoute(readRoute());
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  useEffect(() => {
    if (error?.status === 401) onLogout();
  }, [error, onLogout]);

  function navigate(id) {
    window.location.hash = id === 'admin' ? 'admin' : id ? 'project/' + id : '';
    setRoute(id);
    document.querySelector('.content')?.scrollTo(0, 0);
  }

  function viewProjects() {
    if (route) navigate(null);
    requestAnimationFrame(showProjects);
  }

  async function logout() {
    try {
      await api('/logout', { method: 'POST' });
      window.location.hash = '';
      onLogout();
    } catch (failure) {
      setSignOutError(failure.message);
    }
  }

  return <div className="console">
    <aside className="sidebar">
      <button className="brand-button" onClick={() => navigate(null)} aria-label="VOMP 운영 현황"><Logo /></button>
      <nav aria-label="주 메뉴"><button onClick={() => navigate(null)} className={'nav-link' + (!adminView ? ' active' : '')} aria-label="운영 현황" title="운영 현황"><LayoutGrid size={19} /></button>
        <button onClick={viewProjects} className="nav-link" aria-label="프로젝트 목록" title="프로젝트 목록"><List size={20} /></button>
        {isAdmin && <button onClick={() => navigate('admin')} className={'nav-link' + (adminView ? ' active' : '')} aria-label="회원 관리" title="회원 관리"><Users size={19} /></button>}
      </nav>
      <div className="sidebar-footer">
        <button className="icon-button" aria-label="로그아웃" title="로그아웃" onClick={logout}><LogOut size={18} /></button>
        <span className="avatar" title={name + (isAdmin ? ' · 관리자' : ' · 회원')} aria-label={name}>{name.slice(0, 1).toUpperCase()}</span>
      </div>
    </aside>
    <div className="workspace">
      <header className="topbar"><div className="topbar-main"><strong>{adminView ? '회원 관리' : projectId ? '프로젝트 상세' : '프로젝트'}</strong>
        {!adminView && !projectId && <form className="project-search" onSubmit={(event) => { event.preventDefault(); viewProjects(); }}>
          <Search size={17} /><input type="search" aria-label="프로젝트 검색" placeholder="프로젝트 검색" value={search} onChange={(event) => setSearch(event.target.value)} />
        </form>}
        </div>
        <span className={'topbar-live' + (error ? ' disconnected' : '')}><Radio size={16} />{error ? '연결 확인 필요' : data ? '콘솔 연결됨' : '연결 확인 중'}</span>
      </header>
      <main className="content"><ErrorText message={signOutError} />
        {adminView ? <AdminConsole /> : projectId ? <Detail key={projectId} id={projectId} projects={data} onBack={() => navigate(null)} onChange={refresh} />
          : <Dashboard projects={data} error={error} onAdd={() => setAdding(true)} onOpen={navigate} search={search} />}
      </main>
    </div>
    {adding && <ProjectForm projects={data} onClose={() => setAdding(false)} onSaved={(project) => { setAdding(false); navigate(project.id); refresh(); }} />}
  </div>;
}

function App() {
  const [session, setSession] = useState(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api('/session', { signal: controller.signal }).then(setSession).catch((failure) => {
      if (failure.name !== 'AbortError') setError(failure.message);
    });
    return () => controller.abort();
  }, [attempt]);

  if (!session) return <div className="loading-page"><Logo />
    {error ? <><ErrorText message={error} /><button className="button secondary" onClick={() => {
      setError(''); setAttempt((value) => value + 1);
    }}>다시 연결</button></> : <p className="muted">콘솔을 불러오는 중입니다.</p>}</div>;

  return session.name
    ? <Console name={session.name} role={session.role} onLogout={() => setSession({ needs_setup: false, name: null })} />
    : <Auth session={session} onLogin={(value) => {
      if (['#register', '#login'].includes(window.location.hash)) window.history.replaceState(null, '', window.location.pathname + window.location.search);
      setSession({ needs_setup: false, name: value.name, role: value.role });
    }} />;
}

createRoot(document.getElementById('root')).render(<App />);
