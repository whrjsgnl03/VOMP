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

function AboutFields({ project, autoFocus }) {
  const [links, setLinks] = useState(() => (project?.links || []).map((link, key) => ({ ...link, key })));
  const nextKey = useRef(links.length);

  return <>
    <label>설명<textarea name="description" rows={5} maxLength={2000} defaultValue={project?.description || ''} autoFocus={autoFocus}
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

function AboutForm({ project, onClose, onSaved }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    setPending(true);
    setError('');
    try {
      await api('/projects/' + project.id + '/about', { method: 'PATCH', body: JSON.stringify(readAbout(event.currentTarget)) });
      onSaved();
    } catch (failure) {
      setError(failure.message);
      setPending(false);
    }
  }

  return <Modal title="프로젝트 소개" onClose={onClose}><form className="form" onSubmit={submit}>
    <AboutFields project={project} autoFocus />
    <ErrorText message={error} />
    <div className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>취소</button>
      <button className="button primary" disabled={pending}>{pending ? '저장 중…' : '저장'}</button></div>
  </form></Modal>;
}

function ProjectForm({ projects, onClose, onSaved }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    const { link_label, link_url, ...fields } = Object.fromEntries(new FormData(event.currentTarget));
    const data = { ...fields, ...readAbout(event.currentTarget) };
    data.interval_seconds = Number(data.interval_seconds);
    data.ssh_port = Number(data.ssh_port || 22);
    setPending(true);
    setError('');
    try {
      const project = await api('/projects', { method: 'POST', body: JSON.stringify(data) });
      onSaved(project);
    } catch (failure) {
      setError(failure.message);
      setPending(false);
    }
  }

  return <Modal title="프로젝트 추가" onClose={onClose}>
    <form className="form" onSubmit={submit}>
      <label>프로젝트 이름<input name="name" maxLength={80} placeholder="예: 포트폴리오" autoFocus required /></label>
      <label>상태 확인 URL<input name="url" type="url" placeholder="https://example.com" maxLength={2048} required /></label>
      <label>상태 확인 주기 (초)<input name="interval_seconds" type="number" min={5} max={3600} defaultValue={60} required /></label>
      <ProjectLabelFields projects={projects} />
      {/* 이 기능이 없는 이전 서버에서는 입력한 내용이 저장되지 않으므로 숨긴다. */}
      {(!projects?.length || projects[0].links) && <details className="ssh-fields about-fields"><summary>설명과 관련 링크 (선택)</summary><AboutFields /></details>}
      <details className="ssh-fields"><summary>SSH 접속 정보 (선택)</summary>
        <p className="muted small">지금 비워 두면 상세 화면에서 SSH 터미널을 처음 열 때 입력할 수 있습니다.</p>
        <div className="form-pair"><label>호스트<input name="ssh_host" placeholder="server.example.com" /></label><label>계정 이름<input name="ssh_user" placeholder="deploy" /></label></div>
        <label>포트<input name="ssh_port" type="number" min={1} max={65535} defaultValue={22} /></label>
      </details>
      <ErrorText message={error} />
      <div className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>취소</button>
        <button className="button primary" disabled={pending}>{pending ? '등록 중…' : '프로젝트 등록'}</button></div>
    </form>
  </Modal>;
}

function Settings({ project, projects, onClose, onSaved }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  async function submit(event) {
    event.preventDefault();
    const values = Object.fromEntries(new FormData(event.currentTarget));
    values.interval_seconds = Number(values.interval_seconds);
    setPending(true);
    setError('');
    try {
      await api('/projects/' + project.id + '/settings', {
        method: 'PATCH', body: JSON.stringify(values),
      });
      onSaved();
    } catch (failure) {
      setError(failure.message);
      setPending(false);
    }
  }

  return <Modal title="운영 설정" onClose={onClose}><form className="form" onSubmit={submit}>
    <label>상태 확인 주기 (초)<input autoFocus name="interval_seconds" type="number" min={5} max={3600} defaultValue={project.interval_seconds} required /></label>
    <p className="muted small">현재 주기 {project.interval_seconds}초 · 5초부터 3,600초까지 설정할 수 있습니다.</p>
    <ProjectLabelFields project={project} projects={projects} />
    <ErrorText message={error} />
    <div className="dialog-actions"><button className="button secondary" type="button" onClick={onClose}>취소</button>
      <button className="button primary" disabled={pending}>{pending ? '저장 중…' : '변경사항 저장'}</button></div>
  </form></Modal>;
}

// 목록은 같은 화면에 있으므로 위치를 짧게 표시한다. 작은 화면에서는 필요한 만큼만 이동한다.
function showProjects() {
  const panel = document.querySelector('.projects-section');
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

function DashboardChart({ projects, selected, onSelect, healthy, checked, onList }) {
  const chartProjects = [...(projects || [])].sort((first, second) =>
    (second.last_checked || 0) - (first.last_checked || 0)).slice(0, 7).reverse();
  if (selected && !chartProjects.some((project) => project.id === selected.id)) {
    if (chartProjects.length === 7) chartProjects.shift();
    chartProjects.push(selected);
  }
  const maximum = Math.max(1, ...chartProjects.map((project) => project.response_ms ?? 0));

  return <div className="pulse-chart">
    <div className="pulse-readout">
      <button className="button chart-action" onClick={onList}>프로젝트 목록<ArrowUpRight size={15} /></button>
      <strong>{checked ? Math.round(healthy / checked * 100) + '%' : '—'}</strong>
      <span>현재 정상 비율</span>
      <small>{checked ? '상태 확인을 마친 프로젝트 기준' : '확인된 프로젝트가 없습니다.'}</small>
    </div>
    <div className="pulse-plot" aria-label="최근 확인한 프로젝트별 응답시간">
      {Array.from({ length: 7 }, (_, index) => {
        const project = chartProjects[index - Math.floor((7 - chartProjects.length) / 2)];
        if (!project) return <span key={index} className="pulse-column blank" aria-hidden="true"><i /><span>—</span></span>;
        const active = project.id === selected?.id;
        const duration = project.response_ms;
        const height = duration == null ? 12 : Math.max(12, 76 * duration / maximum);
        const label = duration == null ? '응답시간 없음' : duration.toLocaleString() + ' ms';
        return <button key={project.id} type="button" className={'pulse-column' + (active ? ' picked' : '')}
          style={{ '--pulse-ratio': height / 76 }} aria-pressed={active}
          aria-label={project.name + ' 응답시간 ' + label} title={project.name + ' · ' + label} onClick={() => onSelect(project.id)}>
          <i />{active && <strong>{label}</strong>}<span>{Array.from(project.name)[0]?.toUpperCase()}</span>
        </button>;
      })}
    </div>
  </div>;
}

function ProjectWatchlist({ projects, selected, onSelect, onOpen, onList }) {
  const listed = (projects || []).slice(0, 4);
  if (selected && !listed.some((project) => project.id === selected.id)) listed.splice(3, 1, selected);
  return <section className="panel watch-panel" aria-labelledby="watch-heading">
    <div className="section-heading"><h2 id="watch-heading">프로젝트 상태</h2><Activity size={19} /></div>
    <div className="watch-rows">
      {!listed.length && <p className="watch-empty muted">등록한 프로젝트의 접속 상태가 여기에 표시됩니다.</p>}
      {listed.map((project) => {
        const expanded = project.id === selected?.id;
        return <div key={project.id} className={'watch-row' + (expanded ? ' expanded' : '')}>
          <button className="watch-toggle" onClick={() => onSelect(expanded ? '' : project.id)} aria-expanded={expanded}>
            <span className="watch-icon"><Server size={17} /></span><strong>{project.name}</strong>
            <Pill value={project.status} /><ChevronDown size={17} className="watch-chevron" />
          </button>
          {expanded && <div className="watch-data">
            <dl><div><dt>HTTP 상태</dt><dd>{project.http_code ?? '—'}</dd></div>
              <div><dt>응답시간</dt><dd>{project.response_ms == null ? '—' : project.response_ms.toLocaleString() + ' ms'}</dd></div>
              <div><dt>마지막 확인</dt><dd>{time(project.last_checked, true)}</dd></div></dl>
            <button className="watch-detail" onClick={() => onOpen(project.id)}>상세 보기<ArrowUpRight size={14} /></button>
          </div>}
        </div>;
      })}
    </div>
    <button className="button secondary watch-more" onClick={onList}>전체 프로젝트<ArrowRight size={15} /></button>
  </section>;
}

function Dashboard({ projects, error, onAdd, onOpen, search }) {
  const live = projects?.filter((project) => project.status === 'up').length;
  const down = projects?.filter((project) => project.status === 'down').length;
  const other = projects ? projects.length - live - down : null;
  const [filter, setFilter] = useState('all');
  const [category, setCategory] = useState('');
  const [group, setGroup] = useState('');
  const [highlight, setHighlight] = useState(null);
  const categories = projectLabels(projects, 'category');
  const groups = projectLabels(projects, 'group_name');
  const activeCategory = categories.includes(category) ? category : '';
  const activeGroup = groups.includes(group) ? group : '';
  const term = search.trim().toLocaleLowerCase();
  const selected = highlight === '' ? null : projects?.find((project) => project.id === highlight) || projects?.[0];
  const visible = projects?.filter((project) =>
    (!term || [project.name, project.url, project.category, project.group_name].some((value) => value?.toLocaleLowerCase().includes(term))) &&
    (!activeCategory || project.category === activeCategory) &&
    (!activeGroup || project.group_name === activeGroup) &&
    (filter === 'all' || project.status === filter || (filter === 'pending' && project.status === 'blocked')));

  return <div className="dashboard-grid">
    <div className="dashboard-main">
      <section className="panel dashboard-hero" aria-labelledby="overview-heading">
        <div className="page-heading"><div><h1 id="overview-heading">운영 현황</h1><p>프로젝트의 접속 상태와 응답시간을 확인하세요.</p></div>
          <span className="hero-indicator"><Activity size={16} /> 모니터링</span>
        </div>
        <ErrorText message={error?.message} />
        <div className="overview-metrics">
          <div className="overview-metric lavender"><span>전체 프로젝트 <Box size={18} /></span><strong>{projects?.length ?? '—'}<small>개</small></strong></div>
          <div className="overview-metric yellow"><span>접속 불가 <CircleAlert size={18} /></span><strong>{down ?? '—'}<small>개</small></strong></div>
          <div className="overview-metric neutral"><span>정상 <Check size={18} /></span><strong>{live ?? '—'}<small>개</small></strong></div>
        </div>
        <DashboardChart projects={projects} selected={selected} onSelect={setHighlight} healthy={live} checked={projects ? projects.length - other : 0} onList={showProjects} />
      </section>
      <section className="panel projects-section" aria-labelledby="projects-title">
      <div className="section-heading"><h2 id="projects-title">프로젝트 <span>{projects?.length ?? '—'}</span></h2>
        <div className="filters" aria-label="상태 필터">
          {[['all', '전체'], ['up', '정상'], ['down', '접속 불가'], ['pending', '대기·제한']].map(([key, label]) =>
            <button key={key} onClick={() => setFilter(key)} aria-pressed={filter === key}>{label}</button>)}
        </div>
      </div>
      {(categories.length > 0 || groups.length > 0) && <div className="classification-filters">
        <label>카테고리<select aria-label="카테고리" value={activeCategory} onChange={(event) => setCategory(event.target.value)}>
          <option value="">전체 카테고리</option>{categories.map((value) => <option key={value}>{value}</option>)}
        </select></label>
        <label>그룹<select aria-label="그룹" value={activeGroup} onChange={(event) => setGroup(event.target.value)}>
          <option value="">전체 그룹</option>{groups.map((value) => <option key={value}>{value}</option>)}
        </select></label>
      </div>}
      {projects === null && !error && <div className="panel empty">프로젝트를 불러오는 중입니다.</div>}
      {projects?.length === 0 && <div className="empty"><span className="empty-icon"><Box size={29} strokeWidth={1.6} /></span>
        <h3>첫 프로젝트를 등록하세요</h3><p>주소를 등록하면 VOMP가 접속 상태를 주기적으로 확인합니다.</p></div>}
      {projects?.length > 0 && visible?.length === 0 && <div className="panel empty">선택한 조건에 맞는 프로젝트가 없습니다.</div>}
      {visible?.length > 0 && <div className="panel table-scroll"><table>
        <thead><tr><th>프로젝트</th><th>접속 상태</th><th>최근 배포</th><th>마지막 확인</th><th aria-label="상세 보기" /></tr></thead>
        <tbody>{visible.map((project) => <tr key={project.id}>
          <td><button className="project-link" onClick={() => onOpen(project.id)}>
            <span className="project-icon"><Server size={19} /></span><span><strong>{project.name}</strong><small>{project.url}</small><ProjectTags project={project} /></span>
          </button></td>
          <td><Pill value={project.status} /></td><td><Pill value={project.deploy_status} values={DEPLOY} /></td>
          <td className="muted tabular">{time(project.last_checked, true)}</td>
          <td><button className="icon-button" aria-label={project.name + ' 상세 보기'} onClick={() => onOpen(project.id)}><ArrowUpRight size={17} /></button></td>
        </tr>)}</tbody>
      </table></div>}
      </section>
    </div>
    <aside className="dashboard-aside">
      <ProjectWatchlist projects={projects} selected={selected} onSelect={setHighlight} onOpen={onOpen} onList={showProjects} />
      <section className="quick-panel" aria-labelledby="quick-heading">
        <span className="quick-icon"><Plus size={22} /></span><h2 id="quick-heading">프로젝트 등록</h2>
        <p>서비스 주소를 추가하고 접속 상태 확인을 시작하세요.</p>
        <button className="button quick-add" onClick={onAdd}>프로젝트 추가 <Plus size={16} /></button>
      </section>
    </aside>
  </div>;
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

function Collector({ project, onClose, onChanged }) {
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
  if (isVercelProject(project)) return <Modal title="Vercel 트래픽 연결" onClose={onClose}>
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
      </> : <p className="muted">직접 만든 수집 프로그램에서 기록을 보낼 때만 아래 설정이 필요합니다.</p>}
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

function TrafficChart({ series, metric, selected, onSelect, unit }) {
  const hasData = series.some((item) => item[metric] !== null);
  const max = Math.max(1, ...series.map((item) => item[metric] || 0));
  return <div className="chart">
    <div className="chart-main">
      <div className="chart-axis" aria-hidden="true"><span>{max.toLocaleString()}</span><span>{(max / 2).toLocaleString()}</span><span>0</span></div>
      <div className="chart-plot">
        {!hasData && <span className="chart-message">이 기간에 표시할 지표가 없습니다.</span>}
        <div className="chart-columns">
          {series.map((item) => {
            const value = item[metric];
            const active = selected?.start === item.start;
            return <button key={item.start} className={'chart-column' + (active ? ' selected' : '')}
              aria-pressed={active}
              title={time(item.start) + ' · ' + (value === null ? '지표 없음' : value.toLocaleString() + unit)}
              aria-label={time(item.start) + ' 로그 보기'} onClick={() => onSelect(item)}>
              {value !== null && <span className="bar" style={{ height: Math.max(2, value / max * 100) + '%' }} />}
            </button>;
          })}
        </div>
      </div>
    </div>
    <div className="chart-time" aria-hidden="true">{[0, 0.25, 0.5, 0.75, 1].map((part) =>
      <span key={part}>{time(series[Math.round((series.length - 1) * part)]?.start)}</span>)}</div>
  </div>;
}

function Logs({ projectId, selected }) {
  const path = selected ? '/projects/' + projectId + '/logs?start=' + selected.start + '&end=' + selected.end : null;
  const { data, error } = useLive(path, 4000);
  return <section className="panel detail-panel logs-panel" aria-labelledby="logs-title">
    <div className="section-heading"><h2 id="logs-title"><Terminal size={18} /> 요청 로그</h2>
      {selected && <span className="muted small">{time(selected.start, true)} – {time(selected.end)}</span>}</div>
    <ErrorText message={error?.message} />
    {!selected && <p className="muted panel-message">차트에서 시간대를 선택하면 해당 구간의 로그가 표시됩니다.</p>}
    {selected && !error && !data && <p className="muted panel-message">로그를 불러오는 중입니다.</p>}
    {data?.length === 0 && <p className="muted panel-message">선택한 시간대에 저장된 요청 로그가 없습니다.</p>}
    {data?.length > 0 && <div className="table-scroll"><table className="logs-table"><thead><tr>
      <th>시간</th><th>요청</th><th>HTTP 상태</th><th>응답시간</th></tr></thead>
      <tbody>{data.map((log, index) => <tr key={index}><td className="muted tabular">{time(log.occurred_at, true)}</td>
        <td><code>{log.method} {log.route}</code></td><td><span className={log.status >= 500 ? 'text-danger' : ''}>{log.status}</span></td>
        <td className="tabular">{log.duration_ms == null ? '—' : log.duration_ms.toLocaleString() + ' ms'}</td></tr>)}</tbody></table></div>}
  </section>;
}

function Detail({ id, projects, onBack, onChange }) {
  const [windowSize, setWindowSize] = useState(60);
  const [metric, setMetric] = useState('requests');
  const [selected, setSelected] = useState(null);
  const [modal, setModal] = useState('');
  const [notice, setNotice] = useState('');
  const [connecting, setConnecting] = useState(false);
  const [trafficError, setTrafficError] = useState('');
  const { data, error, refresh } = useLive('/projects/' + id + '?window=' + windowSize, 4000);

  if (!data) return <>
    <button className="back-link" onClick={onBack}><ArrowLeft size={17} /> 운영 현황</button>
    {error ? <ErrorText message={error.message} /> : <p className="muted">프로젝트를 불러오는 중입니다.</p>}
  </>;

  const project = data.project;
  const isVercel = isVercelProject(project);
  const activeMetric = METRICS.find((item) => item.key === metric);
  const current = [...data.series].reverse().find((item) => item.requests !== null);
  const duration = windowSize === 15 ? '30초' : windowSize === 60 ? '2분' : '12분';

  function changed() {
    refresh();
    onChange();
  }

  async function startTraffic() {
    if (isVercel) {
      setModal('collector');
      return;
    }
    setModal('');
    setTrafficError('');
    setConnecting(true);
    try {
      await api('/projects/' + id + '/traffic', { method: 'POST' });
      changed();
    } catch (failure) {
      if (failure.status === 409) setModal('server');
      else setTrafficError(failure.status === 404 && failure.message === 'Not Found'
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
        <button className="button secondary" onClick={() => setModal('settings')}><Settings2 size={17} />운영 설정</button>
        <button className="button secondary delete-button" aria-label="프로젝트 삭제" title="프로젝트 삭제" onClick={() => setModal('delete')}><Trash2 size={17} /></button>
      </div>
    </div>
    <ErrorText message={error?.message || project.check_message} />
    {notice && <p className="notice" role="status"><Check size={16} />{notice}</p>}
    <div className="detail-meta">
      <div><span>마지막 접속 확인</span><strong>{time(project.last_checked, true)}</strong></div>
      <div><span>HTTP 상태</span><strong>{project.http_code ?? '—'}{project.response_ms !== null && <small> / {project.response_ms} ms</small>}</strong></div>
      <div><span>최근 배포</span><Pill value={project.deploy_status} values={DEPLOY} /></div>
      <div><span>상태 확인 주기</span><strong>{project.interval_seconds}초</strong></div>
    </div></div>
    <section className="panel detail-panel traffic-panel" aria-labelledby="traffic-title">
      <div className="section-heading"><h2 id="traffic-title"><Activity size={19} /> 트래픽</h2>
        <div className="traffic-actions">
          <span className={'pill ' + (project.agent_state === 'live' ? 'green' : 'gray')}><i />
            {project.agent_state === 'live' ? '수집 중' : isVercel ? (project.agent_seen_at ? '최근 로그 수신 ' + time(project.agent_seen_at) : 'Vercel 로그 대기') : project.agent_state === 'offline' ? '수집 신호 없음' : '수집기 미연결'}</span>
          <button className="button secondary compact" onClick={() => setModal('collector')}><Settings2 size={15} />트래픽 설정</button>
        </div>
      </div>
      <div className="metric-tabs" aria-label="트래픽 지표">
        {METRICS.map(({ key, label, unit, icon: Icon }) => <button key={key} onClick={() => setMetric(key)} aria-pressed={metric === key}>
          <span><Icon size={16} />{label}</span><strong>{current?.[key] != null ? current[key].toLocaleString() + ' ' + unit : '—'}</strong>
        </button>)}
      </div>
      <div className="chart-toolbar"><span className="muted small">{duration} 단위 · 시간대를 선택해 로그를 확인하세요</span>
        <div className="filters" aria-label="조회 기간">{[[15, '15분'], [60, '1시간'], [360, '6시간']].map(([size, label]) =>
          <button key={size} aria-pressed={windowSize === size} onClick={() => { setSelected(null); setWindowSize(size); }}>{label}</button>)}</div>
      </div>
      {!isVercel && <ErrorText message={trafficError || project.traffic_message} />}
      {isVercel && !project.agent_seen_at && !current ? <div className="traffic-empty">
        <p>Vercel에서 아직 요청 로그를 받지 못했습니다.</p>
        <button className="button primary" onClick={() => setModal('collector')}><Activity size={17} />Vercel 트래픽 설정</button>
        <small className="muted">위의 HTTP 상태는 VOMP가 보낸 접속 확인 요청의 결과입니다.</small>
      </div> :
      project.agent_state === 'unconfigured' ? <div className="traffic-empty">
        <p>서버만 연결하면 방문 기록을 자동으로 읽어 옵니다.</p>
        <button className="button primary" disabled={connecting} onClick={() => project.ssh_host ? startTraffic() : setModal('server')}><Activity size={17} />{connecting ? '서버 확인 중…' : '트래픽 연결'}</button>
        <small className="muted">Nginx·Apache·Caddy 서버를 지원합니다. Caddy는 실행 중인 설정에서 접속 기록을 켭니다.</small>
      </div> : <TrafficChart series={data.series} metric={metric} unit={activeMetric.unit} selected={selected} onSelect={setSelected} />}
    </section>
    <Logs projectId={id} selected={selected} />
    <div className="detail-bottom">
      {project.links && <section className="panel detail-panel about-panel"><div className="section-heading"><h2><FileText size={19} /> 프로젝트 소개</h2>
        <button className="button secondary compact" onClick={() => setModal('about')}><Pencil size={14} />{project.description || project.links.length ? '수정' : '작성'}</button></div>
        <div className="about-body">
          {project.links.length > 0 && <ul className="about-links">{project.links.map((link, index) => <li key={index}>
            <a href={link.url} target="_blank" rel="noreferrer" title={link.url}><Link2 size={14} /><span>{linkName(link)}</span></a></li>)}</ul>}
          {project.description ? <p>{project.description}</p> : !project.links.length && <p className="muted">설명과 GitHub, 문서 같은 링크를 붙여 둘 수 있습니다.</p>}
        </div>
      </section>}
      <section className="panel detail-panel incidents-panel"><div className="section-heading"><h2><Clock3 size={19} /> 장애·복구 기록</h2></div>
        {!data.incidents.length ? <p className="muted panel-message">기록된 장애가 없습니다.</p> : <ul className="incidents">
          {data.incidents.map((incident) => <li key={incident.started_at}>
            <span className="status-dot red" /><div><strong>{time(incident.started_at, true)} 발생</strong>
              <small>{incident.resolved_at ? time(incident.resolved_at, true) + ' 복구' : '장애 진행 중'}</small></div>
          </li>)}
        </ul>}
      </section>
      <section className="panel detail-panel ssh-panel"><div className="section-heading"><h2><Terminal size={19} /> SSH 접속</h2></div>
        <div className="terminal-actions">
          <button className="button primary" onClick={() => setModal('terminal')}><Terminal size={17} />SSH 터미널 열기</button>
          {project.ssh_host && <span className="muted small">{project.ssh_user}@{project.ssh_host}</span>}
        </div>
      </section>
    </div></div>
    {modal === 'settings' && <Settings project={project} projects={projects} onClose={() => setModal('')} onSaved={() => {
      changed(); setModal(''); setNotice('상태 확인 주기를 저장했습니다.');
    }} />}
    {modal === 'about' && <AboutForm project={project} onClose={() => setModal('')} onSaved={() => {
      changed(); setModal(''); setNotice('프로젝트 소개를 저장했습니다.');
    }} />}
    {modal === 'server' && <Suspense fallback={null}><TerminalWindow project={project} api={api} onClose={() => setModal('')} onChanged={changed} onReady={startTraffic} /></Suspense>}
    {modal === 'terminal' && <Suspense fallback={null}><TerminalWindow project={project} api={api} onClose={() => setModal('')} onChanged={changed} /></Suspense>}
    {modal === 'delete' && <DeleteProject project={project} onClose={() => setModal('')} onDeleted={() => { onChange(); onBack(); }} />}
    {modal === 'collector' && <Collector project={project} onClose={() => setModal('')} onChanged={changed} />}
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
      <header className="topbar"><div className="topbar-main"><strong>{adminView ? '회원 관리' : projectId ? '프로젝트 상세' : 'Overview'}</strong>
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
    {adding && <ProjectForm projects={data} onClose={() => setAdding(false)} onSaved={() => { setAdding(false); refresh(); }} />}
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
