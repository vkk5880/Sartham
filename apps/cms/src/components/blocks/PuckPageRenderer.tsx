import { Render } from '@puckeditor/core/rsc';
import { puckConfig } from '@/features/puck/puckConfig';

export interface PuckPageRendererProps {
  /** Hydrated Puck page data. Rendered through the host `puckConfig`. */
  data: unknown;
}

/**
 * Server renderer shared by the public and preview slug pages. Theme bundles are mounted by the
 * layout-level `EsmBlockLoader`, so this component stays cache-pure and reads no request state.
 */
export function PuckPageRenderer({ data }: PuckPageRendererProps) {
  return <Render config={puckConfig as never} data={data as never} />;
}

export default PuckPageRenderer;
