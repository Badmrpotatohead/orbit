import { listOrbitSkills } from '../orbit-skills.js';

export function createSkillsToolCategory({ home } = {}) {
  return {
    category: 'skills',
    toolNames: ['orbit_skills_list'],
    async execute(name) {
      if (name !== 'orbit_skills_list') return undefined;
      try {
        const skills = await listOrbitSkills({ home });
        return { content: [{ type: 'text', text: JSON.stringify(skills, null, 2) }] };
      } catch (error) {
        return { isError: true, content: [{ type: 'text', text: error.message }] };
      }
    },
  };
}
