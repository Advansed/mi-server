IF OBJECT_ID(N'dbo.t_device', N'U') IS NULL
BEGIN
    CREATE TABLE dbo.t_device (
        id         uniqueidentifier NOT NULL CONSTRAINT PK_t_device PRIMARY KEY,
        device_id  nvarchar(64)     NOT NULL,
        shop_id    nvarchar(64)     NOT NULL,
        name       nvarchar(255)    NULL,
        cloud_id   nvarchar(64)     NULL
    );

    CREATE UNIQUE INDEX UX_t_device_device_id ON dbo.t_device (device_id);
END
GO

IF COL_LENGTH(N'dbo.t_logins', N'device_id') IS NULL
    ALTER TABLE dbo.t_logins ADD device_id uniqueidentifier NULL;
GO

IF COL_LENGTH(N'dbo.t_orders', N'receipt_uuid') IS NULL
    ALTER TABLE dbo.t_orders ADD receipt_uuid nvarchar(64) NULL;
GO
