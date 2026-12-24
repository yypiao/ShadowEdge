package ecoauth

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type AccessClaims struct {
	SessionID    string `json:"sid"`
	Email        string `json:"email"`
	TokenVersion int64  `json:"ver"`
	jwt.RegisteredClaims
}

type M2MClaims struct {
	ActorProduct  string `json:"act"`
	TargetProduct string `json:"tgt"`
	WorkspaceID   string `json:"ws"`
	Scope         string `json:"scope"`
	jwt.RegisteredClaims
}

type Entitlement struct {
	WorkspaceID string         `json:"workspace_id"`
	ProductCode string         `json:"product_code"`
	Status      string         `json:"status"`
	Tier        string         `json:"tier"`
	SeatLimit   int            `json:"seat_limit"`
	Features    map[string]any `json:"features"`
	ExpiresAt   *time.Time     `json:"expires_at,omitempty"`
	Version     int64          `json:"version"`
}

type AuthzDecision struct {
	Allowed       bool         `json:"allowed"`
	DenyReason    string       `json:"deny_reason,omitempty"`
	UserID        string       `json:"user_id"`
	WorkspaceID   string       `json:"workspace_id"`
	WorkspaceType string       `json:"workspace_type,omitempty"`
	OrgRole       string       `json:"org_role,omitempty"`
	ProductCode   string       `json:"product_code"`
	Entitlement   *Entitlement `json:"entitlement,omitempty"`
}

type cachedDecision struct {
	decision  *AuthzDecision
	expiresAt time.Time
}

type Client struct {
	baseURL        string
	issuer         string
	internalSecret string
	productCode    string
	httpClient     *http.Client

	jwksMu     sync.RWMutex
	keys       map[string]*ecdsa.PublicKey
	jwksExpiry time.Time

	cacheMu    sync.RWMutex
	authzCache map[string]cachedDecision
	cacheTTL   time.Duration
}

func NewClient(baseURL, issuer, internalSecret string) *Client {
	baseURL = strings.TrimRight(baseURL, "/")
	if issuer == "" {
		issuer = baseURL
	}
	return &Client{
		baseURL:        baseURL,
		issuer:         strings.TrimRight(issuer, "/"),
		internalSecret: internalSecret,
		productCode:    "shadowedge",
		httpClient:     &http.Client{Timeout: 8 * time.Second},
		keys:           map[string]*ecdsa.PublicKey{},
		authzCache:     map[string]cachedDecision{},
		cacheTTL:       60 * time.Second,
	}
}

func (c *Client) VerifyAccessToken(ctx context.Context, tokenStr string) (*AccessClaims, error) {
	var claims AccessClaims
	parsed, err := jwt.ParseWithClaims(tokenStr, &claims, func(t *jwt.Token) (any, error) {
		if t.Method.Alg() != jwt.SigningMethodES256.Alg() {
			return nil, fmt.Errorf("unexpected alg: %s", t.Method.Alg())
		}
		kid, _ := t.Header["kid"].(string)
		return c.keyForKid(ctx, kid)
	}, jwt.WithIssuer(c.issuer), jwt.WithAudience("eco-saas"), jwt.WithValidMethods([]string{jwt.SigningMethodES256.Alg()}))
	if err != nil || !parsed.Valid {
		return nil, errors.New("invalid eco-platform access token")
	}
	return &claims, nil
}

// VerifyM2MToken verifies short-lived cross-product JWTs issued by eco-platform
// for Lankun or Shopro-AI invoking ShadowEdge publish-tasks.
func (c *Client) VerifyM2MToken(ctx context.Context, tokenStr string) (*M2MClaims, error) {
	var claims M2MClaims
	parsed, err := jwt.ParseWithClaims(tokenStr, &claims, func(t *jwt.Token) (any, error) {
		if t.Method.Alg() != jwt.SigningMethodES256.Alg() {
			return nil, fmt.Errorf("unexpected alg: %s", t.Method.Alg())
		}
		kid, _ := t.Header["kid"].(string)
		return c.keyForKid(ctx, kid)
	}, jwt.WithIssuer(c.issuer), jwt.WithAudience("eco-m2m"), jwt.WithValidMethods([]string{jwt.SigningMethodES256.Alg()}))
	if err != nil || !parsed.Valid {
		return nil, errors.New("invalid eco-platform m2m token")
	}
	if claims.TargetProduct != c.productCode {
		return nil, errors.New("m2m token target product mismatch")
	}
	return &claims, nil
}

func (c *Client) ResolveAuthz(ctx context.Context, userID, sessionID, workspaceID string) (*AuthzDecision, error) {
	cacheKey := workspaceID + ":" + userID + ":" + sessionID
	c.cacheMu.RLock()
	if item, ok := c.authzCache[cacheKey]; ok && time.Now().Before(item.expiresAt) {
		c.cacheMu.RUnlock()
		return item.decision, nil
	}
	c.cacheMu.RUnlock()

	body, _ := json.Marshal(map[string]string{
		"user_id":      userID,
		"session_id":   sessionID,
		"workspace_id": workspaceID,
		"product_code": c.productCode,
	})
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.baseURL+"/internal/v1/authz/resolve", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("X-Internal-Secret", c.internalSecret)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 400 {
		return nil, fmt.Errorf("eco-platform authz status %d", resp.StatusCode)
	}
	var dec AuthzDecision
	if err := json.NewDecoder(resp.Body).Decode(&dec); err != nil {
		return nil, err
	}

	c.cacheMu.Lock()
	c.authzCache[cacheKey] = cachedDecision{decision: &dec, expiresAt: time.Now().Add(c.cacheTTL)}
	c.cacheMu.Unlock()
	return &dec, nil
}

func (c *Client) keyForKid(ctx context.Context, kid string) (*ecdsa.PublicKey, error) {
	c.jwksMu.RLock()
	if time.Now().Before(c.jwksExpiry) {
		if k, ok := c.keys[kid]; ok {
			c.jwksMu.RUnlock()
			return k, nil
		}
	}
	c.jwksMu.RUnlock()

	if err := c.refreshJWKS(ctx); err != nil {
		return nil, err
	}
	c.jwksMu.RLock()
	defer c.jwksMu.RUnlock()
	k, ok := c.keys[kid]
	if !ok {
		return nil, fmt.Errorf("unknown jwk kid: %s", kid)
	}
	return k, nil
}

func (c *Client) refreshJWKS(ctx context.Context) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/.well-known/jwks.json", nil)
	if err != nil {
		return err
	}
	resp, err := c.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("jwks fetch status %d", resp.StatusCode)
	}
	var set struct {
		Keys []struct {
			Kty string `json:"kty"`
			Crv string `json:"crv"`
			Kid string `json:"kid"`
			X   string `json:"x"`
			Y   string `json:"y"`
		} `json:"keys"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&set); err != nil {
		return err
	}
	next := make(map[string]*ecdsa.PublicKey, len(set.Keys))
	for _, jwk := range set.Keys {
		if jwk.Kty != "EC" || jwk.Crv != "P-256" {
			continue
		}
		xb, err1 := base64.RawURLEncoding.DecodeString(jwk.X)
		yb, err2 := base64.RawURLEncoding.DecodeString(jwk.Y)
		if err1 != nil || err2 != nil {
			continue
		}
		next[jwk.Kid] = &ecdsa.PublicKey{
			Curve: elliptic.P256(),
			X:     new(big.Int).SetBytes(xb),
			Y:     new(big.Int).SetBytes(yb),
		}
	}
	c.jwksMu.Lock()
	c.keys = next
	c.jwksExpiry = time.Now().Add(5 * time.Minute)
	c.jwksMu.Unlock()
	return nil
}
