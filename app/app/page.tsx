import Workspace from '../Workspace';
import { pageMetadata } from '../lib/site-url';
import './workspace.css';

export const metadata = pageMetadata(
  '/app',
  'SQL Lineage Workspace | QLineage',
  'Open the QLineage workspace to paste or import SQL, build a lineage graph, and inspect dependencies in your browser.',
);

export default function WorkspacePage() {
  return <Workspace />;
}
