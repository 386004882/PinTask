import { useLayoutEffect, useRef, useState } from 'react';
import type { Project, ProjectColor } from '../src/protocol';
import { Icon, ProjectDot } from './workbench-icons';
import type { ProjectOrderControls } from './project-order';

const colors = { blue: '蓝色', green: '绿色', gold: '赭色', red: '砖红' } as const;

interface ProjectManagerProps {
  projects: Project[];
  locked: boolean;
  isLocked(): boolean;
  dirty: boolean;
  order: ProjectOrderControls;
  onClose(): void;
  onOperation(action: () => Promise<unknown>, message: string): Promise<boolean>;
}

export function ProjectManager({ projects, locked, isLocked, dirty, order, onClose, onOperation }: ProjectManagerProps) {
  const [form, setForm] = useState<{ id: string | null; name: string; color: ProjectColor } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const nameInput = useRef<HTMLInputElement>(null);
  const editOrigin = useRef<HTMLButtonElement | null>(null);
  const addButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDeleteButton = useRef<HTMLButtonElement>(null);
  const running = useRef(false);
  useLayoutEffect(() => {
    const node = dialog.current!;
    node.showModal();
    return () => { if (node.open) node.close(); };
  }, []);
  const editing = !!form;
  useLayoutEffect(() => {
    if (editing) {
      nameInput.current?.focus();
      nameInput.current?.select();
    }
  }, [editing]);
  useLayoutEffect(() => {
    if (!editing && editOrigin.current && !locked) {
      const origin = editOrigin.current;
      editOrigin.current = null;
      (origin.isConnected && !origin.disabled ? origin : addButton.current)?.focus();
    }
  }, [editing, locked]);
  useLayoutEffect(() => {
    if (deleting) cancelDeleteButton.current?.focus();
    else deleteButton.current?.focus();
  }, [deleting]);

  function closeForm() {
    setForm(null);
    setError('');
    setDeleting(false);
  }
  function cancelDelete() {
    setDeleting(false);
    setError('');
  }
  function requestCancel() {
    if (running.current || isLocked() || locked) return;
    if (deleting) cancelDelete();
    else if (editing) closeForm();
    else onClose();
  }
  function openForm(project: Project | null, origin: HTMLButtonElement) {
    editOrigin.current = origin;
    setForm(project ? { id: project.id, name: project.name, color: project.color } : { id: null, name: '', color: null });
    setError('');
    setDeleting(false);
  }
  function requestClose() { if (!running.current && !isLocked() && !locked) onClose(); }

  async function submit(remove = false) {
    if (!form || running.current || locked || isLocked()) return;
    if (dirty) { setError('请先保存任务草稿，再修改项目。'); return; }
    const { id, color } = form;
    const name = form.name.trim();
    if (!remove && !name) { setError('项目名称不能为空。'); return; }
    if (remove && (!id || !deleting)) return;
    running.current = true;
    setError('');
    try {
      const ok = await onOperation(remove && id ? () => window.pinTask.deleteProject(id) :
        id ? () => window.pinTask.renameProject(id, name, color) : () => window.pinTask.createProject(name, color),
      remove ? '项目已删除，原任务已改为未归类；任务及历史没有删除。' : id ? '项目已更新。' : '项目已创建。');
      if (ok) onClose();
      else setError('项目操作未成功，请检查名称是否重复或本地存储是否可用。');
    } finally { running.current = false; }
  }

  return <dialog id="project-management" className="project-manager" ref={dialog} aria-labelledby="projects-heading"
    onCancel={event => { event.preventDefault(); requestCancel(); }}>
    <div className="pane-heading"><h2 id="projects-heading">{form ? (form.id ? '编辑项目' : '新建项目') : '项目管理'}</h2>
      <button className="icon-button flat" type="button" disabled={locked} onClick={requestClose} aria-label="关闭项目管理" title="关闭">
        <Icon name="close" />
      </button>
    </div>
    <div hidden={editing}>
      {projects.length === 0 ? <p className="muted">还没有项目。未归类任务也可正常保存、提醒和完成。</p> :
        <ul className="project-management-list">
          {projects.map(project => <li key={project.id} {...order.row(project.id)}>
            <button type="button" className="icon-button flat project-grip" {...order.handle(project.id)}
              aria-label={`调整项目顺序：${project.name}，使用上下方向键`} title="拖动或按 ↑／↓ 排序"><Icon name="grip" /></button>
            <ProjectDot color={project.color} /><span className="project-name">{project.name}</span>
            <button type="button" className="icon-button flat" disabled={locked} aria-label={`编辑项目：${project.name}`} title="编辑项目"
              onClick={event => openForm(project, event.currentTarget)}><Icon name="edit" /></button>
          </li>)}
        </ul>}
      <button className="add-project" type="button" ref={addButton} disabled={locked}
        onClick={event => openForm(null, event.currentTarget)}><Icon name="add" />新建项目</button>
    </div>
    {form && <form onSubmit={event => { event.preventDefault(); if (!deleting) void submit(); }}>
      <label>项目名称<input ref={nameInput} value={form.name} maxLength={100} disabled={locked || deleting}
        onChange={event => setForm({ ...form, name: event.target.value })} /></label>
      <fieldset className="project-palette">
        <legend>颜色标记</legend>
        <div className="project-swatches">
          {([null, 'blue', 'green', 'gold', 'red'] as const).map(color =>
            <button type="button" key={color ?? ''} disabled={locked || deleting} aria-pressed={form.color === color}
              onClick={() => setForm({ ...form, color })}>
              <span className="project-swatch-tile">
                <ProjectDot color={color} />
                {form.color === color && <Icon name="check" />}
              </span>
              {color ? colors[color] : '无标记'}
            </button>)}
        </div>
      </fieldset>
      {!deleting && <div className="actions">
        <button className="primary" type="submit" disabled={locked}>保存</button>
        <button type="button" className="flat" disabled={locked} onClick={closeForm}>取消</button>
        {form.id && <button className="flat project-delete" type="button" disabled={locked} ref={deleteButton}
          onClick={() => setDeleting(true)}>删除项目…</button>}
      </div>}
      {deleting && <div className="draft-notice" role="group" aria-label="确认删除项目">
        <p>删除此项目会把相关任务改为未归类，不删除任务、图片或完成记录。</p>
        <div className="actions"><button type="button" ref={cancelDeleteButton} disabled={locked} onClick={cancelDelete}>取消</button>
          <button type="button" disabled={locked} onClick={() => void submit(true)}>确认删除项目</button></div>
      </div>}
      {error && <p className="error" role="alert">{error}</p>}
    </form>}
  </dialog>;
}
