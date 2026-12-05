import {
  PROFILE_PAGE_SIZES,
  parseProfilePageSize,
  profilePageItems,
  type ProfilePageSize,
} from '../pages/profile-pagination.js';

interface Props {
  total: number;
  page: number;
  pageCount: number;
  start: number;
  end: number;
  pageSize: ProfilePageSize;
  onPageChange: (page: number) => void;
  onPageSizeChange: (pageSize: ProfilePageSize) => void;
}

export function ProfilePagination({
  total, page, pageCount, start, end, pageSize, onPageChange, onPageSizeChange,
}: Props) {
  const items = profilePageItems(page, pageCount);
  return (
    <nav className="profile-pagination-footer" aria-label="环境列表分页">
      <span className="profile-pagination-summary">第 {start + 1}–{end} 项 · 共 {total} 项</span>
      <div className="pagination">
        <label className="profile-page-size">每页
          <select aria-label="每页显示数量" value={pageSize}
            onChange={(event) => onPageSizeChange(parseProfilePageSize(event.target.value))}>
            {PROFILE_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
        <button type="button" className="button small" disabled={page <= 1}
          onClick={() => onPageChange(page - 1)}>上一页</button>
        <div className="profile-page-numbers" aria-label="页码">
          {items.map((item) => typeof item === 'number' ? (
            <button type="button" key={item} className={`profile-page-number${item === page ? ' active' : ''}`}
              aria-label={`第 ${item} 页`} aria-current={item === page ? 'page' : undefined}
              onClick={() => onPageChange(item)}>{item}</button>
          ) : (
            <span key={item} className="profile-page-ellipsis" aria-hidden="true">…</span>
          ))}
        </div>
        <button type="button" className="button small" disabled={page >= pageCount}
          onClick={() => onPageChange(page + 1)}>下一页</button>
      </div>
    </nav>
  );
}
