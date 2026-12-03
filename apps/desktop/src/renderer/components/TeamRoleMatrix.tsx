const ROWS: Array<{ label: string; owner: string; admin: string; leader: string; operator: string; auditor: string }> = [
  { label: '查看团队环境', owner: '全部', admin: '全部', leader: '授权范围', operator: '授权范围', auditor: '授权范围（只读）' },
  { label: '启动 / 关闭环境', owner: '✓', admin: '✓', leader: '✓', operator: '✓', auditor: '—' },
  { label: '编辑环境与店铺账号', owner: '✓', admin: '✓', leader: '✓', operator: '—', auditor: '—' },
  { label: '删除 / 恢复环境', owner: '✓', admin: '✓', leader: '—', operator: '—', auditor: '—' },
  { label: '使用账号自动填充', owner: '✓', admin: '✓', leader: '✓', operator: '✓', auditor: '—' },
  { label: '导出 Cookie / 凭据', owner: '✓', admin: '—', leader: '—', operator: '—', auditor: '—' },
  { label: '管理成员与邀请', owner: '✓', admin: '✓', leader: '—', operator: '—', auditor: '—' },
  { label: '查看操作日志', owner: '✓', admin: '✓', leader: '✓', operator: '—', auditor: '✓' },
  { label: '转移环境 / 所有权', owner: '✓', admin: '—', leader: '—', operator: '—', auditor: '—' },
];

export function TeamRoleMatrix() {
  return <section className="surface-card team-role-panel">
    <div className="section-heading"><div><h3 className="section-title">预设角色权限</h3><p className="section-description">角色决定能执行的动作，分组范围决定能访问哪些环境；自定义角色将在后续开放。</p></div></div>
    <div className="table-scroll"><table className="data-table team-role-table">
      <thead><tr><th>能力</th><th>所有者</th><th>管理员</th><th>组长</th><th>运营</th><th>审计员</th></tr></thead>
      <tbody>{ROWS.map((row) => <tr key={row.label}><td>{row.label}</td><td>{row.owner}</td><td>{row.admin}</td><td>{row.leader}</td><td>{row.operator}</td><td>{row.auditor}</td></tr>)}</tbody>
    </table></div>
    <p className="team-field-note">“全部”指当前团队内全部环境。环境共享与分组过滤上线前，此矩阵用于成员管理和后续鉴权基线，不代表本地个人环境已经被隔离。</p>
  </section>;
}
