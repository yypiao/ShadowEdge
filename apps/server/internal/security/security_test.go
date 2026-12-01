package security

import "testing"

func TestNodeScryptCompatibility(t *testing.T) {
	// 由 Node.js crypto.scryptSync 使用相同参数生成的固定向量。
	const encoded = "scrypt$32768$8$1$AAECAwQFBgcICQoLDA0ODw==$eo40JB24mNWRdcaWU4xBdGepdf/laQaEJfFhiNMVnFj0PuNEj3nUd0jsmETzGZUn8qcsfAhkgx6BK+hi6clfog=="
	if !VerifyPassword("correct horse battery staple", encoded) {
		t.Fatal("Go 无法验证 Node 生成的 scrypt 密码")
	}
	if VerifyPassword("incorrect", encoded) {
		t.Fatal("错误密码不应通过验证")
	}
}

func TestHashPasswordRoundTrip(t *testing.T) {
	first, err := HashPassword("778899")
	if err != nil {
		t.Fatal(err)
	}
	second, err := HashPassword("778899")
	if err != nil {
		t.Fatal(err)
	}
	if first == second {
		t.Fatal("密码哈希必须使用随机盐")
	}
	if !VerifyPassword("778899", first) || VerifyPassword("wrong", first) {
		t.Fatal("密码验证结果不正确")
	}
	if _, err := HashPassword("12345"); err == nil {
		t.Fatal("短密码应被拒绝")
	}
}
