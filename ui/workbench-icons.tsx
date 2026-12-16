import type { ProjectColor } from '../src/protocol';

const paths = {
  add: 'M12 5v14M5 12h14',
  settings: 'M9 4l1.5-.5 1 1.8h1l1-1.8L15 4l.1 2.2 1.4 1 2.1-.6 1 1.3-1.2 1.8.4 1.6 2 .8-.4 1.7-2.2.2-.8 1.4.6 2.1-1.4 1-1.8-1.2-1.6.4-.8 2h-1.7l-.8-2-1.6-.4-1.8 1.2-1.4-1 .6-2.1-.8-1.4-2.2-.2-.4-1.7 2-.8.4-1.6L4.4 8l1-1.3 2.1.6 1.4-1z',
  dashboard: 'M4 4v16h16M8 16v-4h3v4zM13 16V9h3v7zM18 16V6h3v10z',
  edit: 'm15 6 3 3M5 19l1-4L16 5a2 2 0 0 1 3 3L9 18z',
  move: 'M3 8V6h6l2 2h9v11H3v-4M2 12h11m-3-3 3 3-3 3',
  search: 'm15 15 4 4',
  filter: 'M4 7h16M7 12h10M10 17h4',
  close: 'm6 6 12 12M18 6 6 18',
  minimize: 'M6 17h12',
  maximize: 'M6 6h12v12H6z',
  restore: 'M9 8V5h10v10h-3M5 8h11v11H5z',
  'panel-close': 'M4 5h16v14H4zM10 5v14m6-10-2 3 2 3',
  'panel-open': 'M4 5h16v14H4zM10 5v14m4-10 2 3-2 3',
  all: 'M5 5h14v14H5zM8 9h8m-8 4h8m-8 3h4',
  today: 'M5 6h14v13H5zM5 10h14m-9-6v4m4-4v4m-4 7h4',
  pin: 'm14 4 6 6-3 1-3 4v3l-3-3-5 5m5-5-5-5h3l4-3z',
  eye: 'M3 12c2.4-3.5 5.4-5.5 9-5.5s6.6 2 9 5.5c-2.4 3.5-5.4 5.5-9 5.5s-6.6-2-9-5.5z',
  'eye-off': 'M3 12a15 15 0 0 1 4-4M10 6.7a9.5 9.5 0 0 1 2-.2c3.6 0 6.6 2 9 5.5a15 15 0 0 1-4 4m-3 1.3a9.5 9.5 0 0 1-2 .2c-3.6 0-6.6-2-9-5.5m2-7 14 14',
  grip: 'M7 8h10M7 12h10M7 16h10',
  check: 'm5 12 4 4 10-10',
};

export function Icon({ name }: { name: keyof typeof paths }) {
  return <svg className="workbench-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
    <path d={paths[name]} />
    {name === 'settings' && <circle cx="12" cy="12" r="3" />}
    {name === 'search' && <circle cx="10.5" cy="10.5" r="5.5" />}
    {name === 'eye' && <circle cx="12" cy="12" r="2" />}
  </svg>;
}

export function ProjectDot({ color }: { color?: ProjectColor }) {
  return <span className="project-dot" data-color={color ?? undefined} aria-hidden="true" />;
}
