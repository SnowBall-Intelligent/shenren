import { TablePagination } from '@mui/material'
type Props = {
  page: number
  pageSize: number
  total: number
  setPage: (p: number) => void
  changeSize: (size: number) => void
  disabled?: boolean
}
export default function AdminPagination({
  page,
  pageSize,
  total,
  setPage,
  changeSize,
  disabled,
}: Props) {
  return (
    <TablePagination
      component="div"
      disabled={disabled}
      count={total}
      page={Math.max(0, Math.min(page, Math.ceil(total / pageSize)) - 1)}
      onPageChange={(_, n) => setPage(n + 1)}
      rowsPerPage={pageSize}
      onRowsPerPageChange={(e) => changeSize(Number(e.target.value))}
      rowsPerPageOptions={[10, 20, 50]}
      labelRowsPerPage="每页"
      getItemAriaLabel={(type) =>
        ({ next: '下一页', previous: '上一页', first: '首页', last: '末页' })[type]
      }
      labelDisplayedRows={({ from, to, count }) => `${from}–${to} / ${count}`}
    />
  )
}
