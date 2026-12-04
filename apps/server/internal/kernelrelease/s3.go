package kernelrelease

import (
	"context"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

const downloadURLTTL = 15 * time.Minute

// S3Config 只用于给受信任的发布对象生成短期 GET 地址；服务端不中转大文件。
type S3Config struct {
	Endpoint        string
	Region          string
	Bucket          string
	AccessKeyID     string
	SecretAccessKey string
}

// S3Signer 仅允许签署发布桶中的不可变 kernel/ 对象。
type S3Signer struct {
	bucket string
	client *s3.PresignClient
}

func NewS3Signer(config S3Config) (*S3Signer, error) {
	config.Endpoint = strings.TrimRight(strings.TrimSpace(config.Endpoint), "/")
	config.Bucket = strings.TrimSpace(config.Bucket)
	config.AccessKeyID = strings.TrimSpace(config.AccessKeyID)
	config.SecretAccessKey = strings.TrimSpace(config.SecretAccessKey)

	configured := 0
	for _, value := range []string{config.Endpoint, config.Bucket, config.AccessKeyID, config.SecretAccessKey} {
		if value != "" {
			configured++
		}
	}
	if configured == 0 {
		return nil, nil
	}
	if configured != 4 {
		return nil, errors.New("KERNEL_S3_ENDPOINT、KERNEL_S3_BUCKET、KERNEL_S3_ACCESS_KEY、KERNEL_S3_SECRET_KEY 必须同时配置")
	}
	parsed, err := url.Parse(config.Endpoint)
	if err != nil || (parsed.Scheme != "https" && parsed.Scheme != "http") || parsed.Host == "" ||
		parsed.User != nil || parsed.RawQuery != "" || parsed.Fragment != "" ||
		(parsed.Path != "" && parsed.Path != "/") {
		return nil, errors.New("KERNEL_S3_ENDPOINT 必须是不带路径、凭据和查询参数的 HTTP(S) 地址")
	}
	if !bucketPattern.MatchString(config.Bucket) {
		return nil, errors.New("KERNEL_S3_BUCKET 格式无效")
	}
	region := strings.TrimSpace(config.Region)
	if region == "" {
		region = "us-east-1"
	}
	client := s3.NewFromConfig(aws.Config{
		Region:      region,
		Credentials: credentials.NewStaticCredentialsProvider(config.AccessKeyID, config.SecretAccessKey, ""),
	}, func(options *s3.Options) {
		options.BaseEndpoint = aws.String(config.Endpoint)
		options.UsePathStyle = true
	})
	return &S3Signer{bucket: config.Bucket, client: s3.NewPresignClient(client)}, nil
}

func (s *S3Signer) SignDownloadURL(ctx context.Context, raw string) (string, error) {
	key, err := s.objectKey(raw)
	if err != nil {
		return "", err
	}
	request, err := s.client.PresignGetObject(ctx, &s3.GetObjectInput{
		Bucket: aws.String(s.bucket),
		Key:    aws.String(key),
	}, func(options *s3.PresignOptions) {
		options.Expires = downloadURLTTL
	})
	if err != nil {
		return "", fmt.Errorf("签署内核下载地址: %w", err)
	}
	return request.URL, nil
}

func (s *S3Signer) objectKey(raw string) (string, error) {
	parsed, err := url.Parse(raw)
	if err != nil || parsed.Scheme != "s3" || parsed.Host != s.bucket || parsed.User != nil ||
		parsed.RawQuery != "" || parsed.Fragment != "" {
		return "", errors.New("内核对象必须使用 s3://配置桶/对象键")
	}
	key := strings.TrimPrefix(parsed.Path, "/")
	if !validObjectKey(key) {
		return "", errors.New("内核对象键无效")
	}
	return key, nil
}

var bucketPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$`)

func validObjectKey(key string) bool {
	if key == "" || len(key) > 1024 || strings.HasPrefix(key, "/") || strings.Contains(key, "\\") {
		return false
	}
	for _, segment := range strings.Split(key, "/") {
		if segment == "" || segment == "." || segment == ".." {
			return false
		}
	}
	return true
}
