package ecoauth

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func TestVerifyAccessAndM2MTokens(t *testing.T) {
	priv, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	xb := make([]byte, 32)
	yb := make([]byte, 32)
	priv.PublicKey.X.FillBytes(xb)
	priv.PublicKey.Y.FillBytes(yb)

	ts := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/.well-known/jwks.json" {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"keys": []map[string]string{{
					"kty": "EC", "crv": "P-256", "alg": "ES256", "kid": "k1",
					"x": base64.RawURLEncoding.EncodeToString(xb),
					"y": base64.RawURLEncoding.EncodeToString(yb),
				}},
			})
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer ts.Close()

	client := NewClient(ts.URL, "https://auth.test", "secret")

	// Sign valid M2M token for lankun -> shadowedge
	m2m := jwt.NewWithClaims(jwt.SigningMethodES256, M2MClaims{
		ActorProduct:  "lankun",
		TargetProduct: "shadowedge",
		WorkspaceID:   "ws-1",
		Scope:         "publish:write",
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "https://auth.test",
			Subject:   "user-1",
			Audience:  jwt.ClaimStrings{"eco-m2m"},
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(5 * time.Minute)),
		},
	})
	m2m.Header["kid"] = "k1"
	signedM2M, err := m2m.SignedString(priv)
	if err != nil {
		t.Fatalf("SignedString: %v", err)
	}

	parsed, err := client.VerifyM2MToken(context.Background(), signedM2M)
	if err != nil {
		t.Fatalf("VerifyM2MToken: %v", err)
	}
	if parsed.ActorProduct != "lankun" || parsed.WorkspaceID != "ws-1" {
		t.Fatalf("unexpected m2m claims: %+v", parsed)
	}

	// Token targeting another product must be rejected.
	wrongTarget := jwt.NewWithClaims(jwt.SigningMethodES256, M2MClaims{
		ActorProduct:  "lankun",
		TargetProduct: "shopro",
		WorkspaceID:   "ws-1",
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer:    "https://auth.test",
			Subject:   "user-1",
			Audience:  jwt.ClaimStrings{"eco-m2m"},
			ExpiresAt: jwt.NewNumericDate(time.Now().Add(5 * time.Minute)),
		},
	})
	wrongTarget.Header["kid"] = "k1"
	signedWrong, _ := wrongTarget.SignedString(priv)
	if _, err := client.VerifyM2MToken(context.Background(), signedWrong); err == nil {
		t.Fatal("expected mismatch target product m2m token to be rejected")
	}
}
