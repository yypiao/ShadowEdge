package httpapi

import (
	"context"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
	"github.com/yypiao/ShadowEdge/apps/server/internal/api"
)

type authClaims struct {
	SessionID   string `json:"sid"`
	WorkspaceID string `json:"workspaceId"`
	DeviceID    string `json:"deviceId"`
	jwt.RegisteredClaims
}

func (s *Server) requireAuth(w http.ResponseWriter, r *http.Request) (api.AuthContext, bool) {
	header := r.Header.Get("Authorization")
	if !strings.HasPrefix(header, "Bearer ") {
		api.WriteError(w, api.NewError("E_AUTH_SESSION_EXPIRED", "登录凭证无效或已过期"))
		return api.AuthContext{}, false
	}
	claims := &authClaims{}
	token, err := jwt.ParseWithClaims(strings.TrimPrefix(header, "Bearer "), claims,
		func(token *jwt.Token) (any, error) { return []byte(s.config.JWTSecret), nil },
		jwt.WithValidMethods([]string{jwt.SigningMethodHS256.Alg()}))
	if err != nil || !token.Valid || !validUUID(claims.Subject) || !validUUID(claims.SessionID) ||
		!validUUID(claims.WorkspaceID) || !validUUID(claims.DeviceID) {
		api.WriteError(w, api.NewError("E_AUTH_SESSION_EXPIRED", "登录凭证无效或已过期"))
		return api.AuthContext{}, false
	}
	if err := s.auth.AssertSession(r.Context(), claims.SessionID, claims.Subject); err != nil {
		api.WriteError(w, err)
		return api.AuthContext{}, false
	}
	return api.AuthContext{UserID: claims.Subject, SessionID: claims.SessionID,
		WorkspaceID: claims.WorkspaceID, DeviceID: claims.DeviceID}, true
}

type rateBucket struct {
	resetAt time.Time
	count   int
}

type rateLimiter struct {
	mu      sync.Mutex
	buckets map[string]rateBucket
}

func newRateLimiter() *rateLimiter { return &rateLimiter{buckets: make(map[string]rateBucket)} }

func (l *rateLimiter) middleware(scope string, maximum int) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			now := time.Now()
			key := scope + ":" + clientIP(r)
			l.mu.Lock()
			bucket := l.buckets[key]
			if now.After(bucket.resetAt) {
				bucket = rateBucket{resetAt: now.Add(time.Minute)}
			}
			bucket.count++
			l.buckets[key] = bucket
			if len(l.buckets) > 10000 {
				for candidate, value := range l.buckets {
					if now.After(value.resetAt) {
						delete(l.buckets, candidate)
					}
				}
			}
			l.mu.Unlock()
			if bucket.count > maximum {
				w.Header().Set("Retry-After", "60")
				api.WriteError(w, api.RetryableError("E_AUTH_RATE_LIMITED", "请求过于频繁，请稍后重试"))
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}

func clientIP(r *http.Request) string {
	if trustProxy(r.Context()) {
		if forwarded := strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-For"), ",")[0]); forwarded != "" {
			return forwarded
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

type trustProxyKey struct{}

func withTrustProxy(ctx context.Context, enabled bool) context.Context {
	return context.WithValue(ctx, trustProxyKey{}, enabled)
}

func trustProxy(ctx context.Context) bool {
	enabled, _ := ctx.Value(trustProxyKey{}).(bool)
	return enabled
}

func (s *Server) baseMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if recovered := recover(); recovered != nil {
				slog.Error("HTTP 请求异常", "error", recovered)
				api.WriteError(w, api.RetryableError("E_INTERNAL", "服务器内部错误"))
			}
		}()
		origin := r.Header.Get("Origin")
		for _, allowed := range s.config.CORSOrigins {
			if origin == allowed {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type")
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
				w.Header().Add("Vary", "Origin")
				break
			}
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		r = r.WithContext(withTrustProxy(r.Context(), s.config.TrustProxy))
		next.ServeHTTP(w, r)
	})
}

func validUUID(value string) bool {
	_, err := uuid.Parse(value)
	return err == nil
}
