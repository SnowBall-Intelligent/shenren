import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { Link as RouterLink, Navigate, Outlet, useLocation, useNavigate } from 'react-router-dom'
import {
  AppBar,
  Alert,
  Box,
  Collapse,
  Divider,
  Drawer,
  IconButton,
  List,
  ListItemButton,
  ListItemIcon,
  ListItemText,
  Toolbar,
  Typography,
  Button,
  CircularProgress,
  useMediaQuery,
  useTheme,
} from '@mui/material'
import MenuIcon from '@mui/icons-material/Menu'
import FormatQuoteIcon from '@mui/icons-material/FormatQuote'
import RateReviewIcon from '@mui/icons-material/RateReview'
import ListAltIcon from '@mui/icons-material/ListAlt'
import ExpandLess from '@mui/icons-material/ExpandLess'
import ExpandMore from '@mui/icons-material/ExpandMore'
import PeopleIcon from '@mui/icons-material/People'
import SettingsIcon from '@mui/icons-material/Settings'
import InfoOutlinedIcon from '@mui/icons-material/InfoOutlined'
import VerifiedUserIcon from '@mui/icons-material/VerifiedUser'
import AdminPanelSettingsIcon from '@mui/icons-material/AdminPanelSettings'
import LogoutIcon from '@mui/icons-material/Logout'
import HomeIcon from '@mui/icons-material/Home'
import VpnKeyIcon from '@mui/icons-material/VpnKey'
import ManageAccountsIcon from '@mui/icons-material/ManageAccounts'
import { adminApi } from '../api'
import type { AdminMe } from '../api/types'
import { useToast } from '../components/useToast'
import { ApiError, SESSION_EXPIRED } from '../api/client'
import ThemeModeButton from '../components/ThemeModeButton'

const DRAWER_WIDTH = 240

type NavLeaf = { to: string; label: string; icon: ReactNode; superOnly?: boolean }
type NavGroup = {
  id: string
  label: string
  icon: ReactNode
  children: NavLeaf[]
  superOnly?: boolean
}
type NavItem = NavLeaf | NavGroup

function isNavGroup(item: NavItem): item is NavGroup {
  return 'children' in item
}

const navItems: NavItem[] = [
  {
    id: 'quotes',
    label: '言论管理',
    icon: <FormatQuoteIcon />,
    children: [
      { to: '/admin/quotes/review', label: '言论审核', icon: <RateReviewIcon /> },
      { to: '/admin/quotes/list', label: '言论列表', icon: <ListAltIcon /> },
    ],
  },
  { to: '/admin/persons', label: '神人管理', icon: <PeopleIcon /> },
  { to: '/admin/account', label: '账号设置', icon: <ManageAccountsIcon /> },
  {
    id: 'settings',
    label: '系统设置',
    icon: <SettingsIcon />,
    superOnly: true,
    children: [
      { to: '/admin/settings', label: '基本信息', icon: <InfoOutlinedIcon /> },
      { to: '/admin/settings/captcha', label: '人机验证', icon: <VerifiedUserIcon /> },
      { to: '/admin/api-keys', label: 'API Key', icon: <VpnKeyIcon /> },
      { to: '/admin/admins', label: '管理员', icon: <AdminPanelSettingsIcon /> },
    ],
  },
]

function isGroupActive(group: NavGroup, pathname: string) {
  return group.children.some(
    (child) => pathname === child.to || pathname.startsWith(`${child.to}/`),
  )
}

function isRestrictedPath(pathname: string) {
  return (
    pathname.startsWith('/admin/api-keys') ||
    pathname.startsWith('/admin/settings') ||
    pathname.startsWith('/admin/admins')
  )
}

function activeGroupId(pathname: string): string | null {
  const group = navItems.find((item) => isNavGroup(item) && isGroupActive(item, pathname))
  return group && isNavGroup(group) ? group.id : null
}

function pageTitle(pathname: string): string {
  for (const item of navItems) {
    if (isNavGroup(item)) {
      const child = item.children.find((c) => pathname === c.to)
      if (child) return child.label
    } else if (pathname.startsWith(item.to)) {
      return item.label
    }
  }
  return '后台'
}

export default function AdminLayout() {
  const theme = useTheme()
  const isMobile = useMediaQuery(theme.breakpoints.down('md'))
  const [mobileOpen, setMobileOpen] = useState(false)
  const [me, setMe] = useState<AdminMe | null>(null)
  const [loading, setLoading] = useState(true)
  const toast = useToast()
  const generation = useRef(0)
  const [loadError, setLoadError] = useState('')
  const [loggingOut, setLoggingOut] = useState(false)
  const [unauthorized, setUnauthorized] = useState(false)
  const [openGroupId, setOpenGroupId] = useState<string | null>(null)
  const location = useLocation()
  const navigate = useNavigate()

  useEffect(() => {
    setOpenGroupId(activeGroupId(location.pathname))
  }, [location.pathname])

  const openGroup = (id: string) => {
    setOpenGroupId((current) => (current === id ? null : id))
  }

  const loadMe = useCallback(async () => {
    const request = ++generation.current
    setLoading(true)
    setLoadError('')
    try {
      const user = await adminApi.me()
      if (request !== generation.current) return
      setMe(user)
      setUnauthorized(false)
    } catch (error) {
      if (request !== generation.current) return
      if (error instanceof ApiError && error.status === 401) setUnauthorized(true)
      else
        setLoadError(error instanceof ApiError ? error.message : '无法连接后台，请检查网络后重试')
    } finally {
      if (request === generation.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    const expire = () => {
      generation.current++
      setUnauthorized(true)
      setLoading(false)
    }
    window.addEventListener(SESSION_EXPIRED, expire)
    void loadMe()
    return () => {
      window.removeEventListener(SESSION_EXPIRED, expire)
    }
  }, [loadMe])

  const handleLogout = async () => {
    if (loggingOut) return
    setLoggingOut(true)
    try {
      await adminApi.logout()
      navigate('/admin/login', { replace: true })
    } catch (err) {
      toast.fromError(err)
      setLoggingOut(false)
    }
  }

  if (loading) {
    return (
      <Box sx={{ display: 'flex', justifyContent: 'center', py: 10 }}>
        <CircularProgress />
      </Box>
    )
  }

  if (loadError && !unauthorized)
    return (
      <Alert
        severity="error"
        sx={{ m: 3 }}
        action={<Button onClick={() => void loadMe()}>重试</Button>}
      >
        {loadError}
      </Alert>
    )
  if (unauthorized || !me) {
    return <Navigate to="/admin/login" replace state={{ from: location.pathname }} />
  }

  if (me.role !== 'super_admin' && isRestrictedPath(location.pathname)) {
    return <Navigate to="/admin/quotes/review" replace />
  }

  const visibleNavItems = navItems.filter((item) => me.role === 'super_admin' || !item.superOnly)

  const drawer = (
    <Box sx={{ display: 'flex', flexDirection: 'column', height: '100%' }}>
      <Toolbar>
        <Typography variant="subtitle1" sx={{ fontWeight: 700 }}>
          管理后台
        </Typography>
      </Toolbar>
      <Divider />
      <List sx={{ flex: 1 }}>
        {visibleNavItems.map((item) =>
          isNavGroup(item) ? (
            <Box key={item.id}>
              <ListItemButton
                selected={isGroupActive(item, location.pathname)}
                onClick={() => openGroup(item.id)}
              >
                <ListItemIcon sx={{ minWidth: 40 }}>{item.icon}</ListItemIcon>
                <ListItemText primary={item.label} />
                {openGroupId === item.id ? <ExpandLess /> : <ExpandMore />}
              </ListItemButton>
              <Collapse in={openGroupId === item.id} timeout="auto" unmountOnExit>
                <List disablePadding>
                  {item.children.map((child) => (
                    <ListItemButton
                      key={child.to}
                      component={RouterLink}
                      to={child.to}
                      selected={location.pathname === child.to}
                      onClick={() => {
                        setOpenGroupId(item.id)
                        setMobileOpen(false)
                      }}
                      sx={{ pl: 4 }}
                    >
                      <ListItemIcon sx={{ minWidth: 40 }}>{child.icon}</ListItemIcon>
                      <ListItemText primary={child.label} />
                    </ListItemButton>
                  ))}
                </List>
              </Collapse>
            </Box>
          ) : (
            <ListItemButton
              key={item.to}
              component={RouterLink}
              to={item.to}
              selected={location.pathname.startsWith(item.to)}
              onClick={() => {
                setOpenGroupId(null)
                setMobileOpen(false)
              }}
            >
              <ListItemIcon sx={{ minWidth: 40 }}>{item.icon}</ListItemIcon>
              <ListItemText primary={item.label} />
            </ListItemButton>
          ),
        )}
      </List>
      <Divider />
      <List>
        <ListItemButton component={RouterLink} to="/" onClick={() => setMobileOpen(false)}>
          <ListItemIcon sx={{ minWidth: 40 }}>
            <HomeIcon />
          </ListItemIcon>
          <ListItemText primary="返回前台" />
        </ListItemButton>
        <ListItemButton disabled={loggingOut} onClick={() => void handleLogout()}>
          <ListItemIcon sx={{ minWidth: 40 }}>
            <LogoutIcon />
          </ListItemIcon>
          <ListItemText primary="退出登录" />
        </ListItemButton>
      </List>
    </Box>
  )

  return (
    <Box sx={{ display: 'flex', minHeight: '100vh', bgcolor: 'background.default' }}>
      <AppBar
        position="fixed"
        sx={{
          width: { md: `calc(100% - ${DRAWER_WIDTH}px)` },
          ml: { md: `${DRAWER_WIDTH}px` },
          bgcolor: 'background.paper',
          color: 'text.primary',
          borderBottom: 1,
          borderColor: 'divider',
        }}
        elevation={0}
      >
        <Toolbar>
          {isMobile ? (
            <IconButton
              color="inherit"
              edge="start"
              onClick={() => setMobileOpen(true)}
              sx={{ mr: 1 }}
            >
              <MenuIcon />
            </IconButton>
          ) : null}
          <Typography variant="h6" sx={{ flexGrow: 1 }}>
            {pageTitle(location.pathname)}
          </Typography>
          <Typography variant="body2" color="text.secondary" sx={{ mr: 2 }}>
            {me.username}
          </Typography>
          <ThemeModeButton />
          <Button
            color="inherit"
            size="small"
            disabled={loggingOut}
            onClick={() => void handleLogout()}
            startIcon={<LogoutIcon />}
          >
            退出
          </Button>
        </Toolbar>
      </AppBar>

      <Box component="nav" sx={{ width: { md: DRAWER_WIDTH }, flexShrink: { md: 0 } }}>
        <Drawer
          variant="temporary"
          open={mobileOpen}
          onClose={() => setMobileOpen(false)}
          ModalProps={{ keepMounted: true }}
          sx={{
            display: { xs: 'block', md: 'none' },
            '& .MuiDrawer-paper': { width: DRAWER_WIDTH, boxSizing: 'border-box' },
          }}
        >
          {drawer}
        </Drawer>
        <Drawer
          variant="permanent"
          open
          sx={{
            display: { xs: 'none', md: 'block' },
            '& .MuiDrawer-paper': { width: DRAWER_WIDTH, boxSizing: 'border-box' },
          }}
        >
          {drawer}
        </Drawer>
      </Box>

      <Box
        component="main"
        sx={{
          flexGrow: 1,
          p: { xs: 2, md: 3 },
          width: { md: `calc(100% - ${DRAWER_WIDTH}px)` },
          mt: 8,
        }}
      >
        <Outlet context={{ me, reloadMe: loadMe }} />
      </Box>
    </Box>
  )
}
