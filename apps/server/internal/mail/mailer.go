package mail

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/mail"
	"net/smtp"
	"net/url"
	"strconv"
	"strings"
	"time"
)

type Mailer interface {
	Send(to, subject, text string) error
}

type SMTPMailer struct {
	rawURL string
	from   string
}

func NewSMTP(rawURL, from string) *SMTPMailer {
	return &SMTPMailer{rawURL: rawURL, from: from}
}

func (m *SMTPMailer) Send(to, subject, text string) error {
	if m.rawURL == "" {
		return errors.New("SMTP_URL 未配置")
	}
	u, err := url.Parse(m.rawURL)
	if err != nil || (u.Scheme != "smtp" && u.Scheme != "smtps") || u.Hostname() == "" {
		return errors.New("SMTP_URL 必须是 smtp:// 或 smtps:// 地址")
	}
	from, err := mail.ParseAddress(m.from)
	if err != nil {
		return fmt.Errorf("MAIL_FROM 无效: %w", err)
	}
	recipient, err := mail.ParseAddress(to)
	if err != nil {
		return fmt.Errorf("收件地址无效: %w", err)
	}
	port := u.Port()
	if port == "" {
		if u.Scheme == "smtps" {
			port = "465"
		} else {
			port = "587"
		}
	}
	if _, err := strconv.Atoi(port); err != nil {
		return errors.New("SMTP 端口无效")
	}
	address := net.JoinHostPort(u.Hostname(), port)
	dialer := &net.Dialer{Timeout: 15 * time.Second}
	var client *smtp.Client
	if u.Scheme == "smtps" {
		conn, err := tls.DialWithDialer(dialer, "tcp", address, &tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12})
		if err != nil {
			return fmt.Errorf("连接 SMTP TLS 失败: %w", err)
		}
		client, err = smtp.NewClient(conn, u.Hostname())
		if err != nil {
			_ = conn.Close()
			return err
		}
	} else {
		conn, err := dialer.Dial("tcp", address)
		if err != nil {
			return fmt.Errorf("连接 SMTP 失败: %w", err)
		}
		client, err = smtp.NewClient(conn, u.Hostname())
		if err != nil {
			_ = conn.Close()
			return err
		}
		if ok, _ := client.Extension("STARTTLS"); ok {
			if err := client.StartTLS(&tls.Config{ServerName: u.Hostname(), MinVersion: tls.VersionTLS12}); err != nil {
				_ = client.Close()
				return fmt.Errorf("SMTP STARTTLS 失败: %w", err)
			}
		}
	}
	defer client.Close()
	if u.User != nil {
		password, _ := u.User.Password()
		if ok, _ := client.Extension("AUTH"); ok {
			if err := client.Auth(smtp.PlainAuth("", u.User.Username(), password, u.Hostname())); err != nil {
				return fmt.Errorf("SMTP 认证失败: %w", err)
			}
		}
	}
	if err := client.Mail(from.Address); err != nil {
		return err
	}
	if err := client.Rcpt(recipient.Address); err != nil {
		return err
	}
	writer, err := client.Data()
	if err != nil {
		return err
	}
	message := strings.Join([]string{
		"From: " + m.from,
		"To: " + to,
		"Subject: " + subject,
		"MIME-Version: 1.0",
		"Content-Type: text/plain; charset=UTF-8",
		"Content-Transfer-Encoding: 8bit",
		"", text,
	}, "\r\n")
	if _, err := writer.Write([]byte(message)); err != nil {
		_ = writer.Close()
		return err
	}
	if err := writer.Close(); err != nil {
		return err
	}
	return client.Quit()
}
