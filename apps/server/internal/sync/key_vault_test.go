package sync

import "testing"

func TestNodeWorkspaceKeyVaultCompatibility(t *testing.T) {
	const master = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f"
	const workspace = "ffeeddccbbaa99887766554433221100ffeeddccbbaa99887766554433221100"
	const sealed = `{"ciphertext":"KNd5Sxo8fqnqJDt6bGWj+YEY28ORQNm0/1zkNscXDoqjTkIPxoW/aFiAYUQQ3CiUGHdi9jyeKiL29XjFgPA6OwwzFOes4vwzqSnRzZClNbI=","wrappedKey":"55ZnK2m3lxqkulgDNvueNv9Hy9STrl14tLg1h7YVvE3O9EKp+LN9ocGanDRpVdiMQ2wmxHjNbRPbeQ5N","iv":"9yogrJoiOxN6cYpU"}`
	vault, err := NewWorkspaceKeyVault(master, "unused-jwt-secret")
	if err != nil {
		t.Fatal(err)
	}
	opened, err := vault.Open(sealed)
	if err != nil {
		t.Fatal(err)
	}
	if opened != workspace {
		t.Fatalf("工作区密钥不匹配: %s", opened)
	}
	resealed, err := vault.Seal(workspace)
	if err != nil {
		t.Fatal(err)
	}
	opened, err = vault.Open(resealed)
	if err != nil || opened != workspace {
		t.Fatalf("Go 密钥保险箱往返失败: %v", err)
	}
}
