import { listReadout } from '../core/list-readout.js';
import type { JarvisTool } from '../core/tool-registry.js';

const projects = listReadout({
  items: 'projects',
  total: 'total',
  noun: { en: { one: 'Factory project', many: 'Factory projects' }, da: { one: 'Factory-projekt', many: 'Factory-projekter' } },
  describe: project => [project.name],
});

/**
 * What Dan is told from a finished list of Software Factory projects when the model wrote no answer. The tool returns every active
 * project as a bare list, so the list is the whole answer and its length is the full count.
 */
export const factoryProjectsReadout: NonNullable<JarvisTool['readout']> = (result, input, language) =>
  Array.isArray(result) ? projects({ projects: result, total: result.length }, input, language) : undefined;
