import type { V3Employee } from '../types';

export function employeeProjectIds(employee: V3Employee) {
  return employee.projectIds ?? (employee.projectId ? [employee.projectId] : []);
}

export function projectStatus(employee: V3Employee, projectId: string) {
  return employee.projectReadiness?.find(item => item.projectId === projectId);
}

/** Older responses only have the global state and the list of projects. */
export function readyForProject(employee: V3Employee, projectId: string | undefined) {
  return employee.state === 'ready' && !!projectId && employeeProjectIds(employee).includes(projectId)
    && (employee.projectReadiness === undefined || projectStatus(employee, projectId)?.status === 'ready');
}

export function hasReadyProject(employee: V3Employee) {
  return employeeProjectIds(employee).some(id => readyForProject(employee, id));
}

export function projectCountLabel(employee: V3Employee) {
  const count = employeeProjectIds(employee).length;
  return count ? count + ' 个项目' : '未分配';
}

export function employeeGroups(employees: V3Employee[]) {
  return [
    { name: '我的员工', people: employees.filter(employee => employee.ownership === 'mine') },
    { name: '项目中的其他员工', people: employees.filter(employee => employee.ownership !== 'mine') },
  ];
}
