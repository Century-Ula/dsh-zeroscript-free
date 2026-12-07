--!nonstrict
-- Deliberately bad Luau used only as a static-audit fixture.
-- It contains exactly three intended defects, one per block below, and is never
-- run by anything: `zs_audit_luau` must report at least one finding for each.

local Players = game:GetService("Players")
local ReplicatedStorage = game:GetService("ReplicatedStorage")

local GrantCoins = ReplicatedStorage:WaitForChild("GrantCoins")

-- Defect 1: unvalidated RemoteEvent handler. The payload is trusted straight
-- from the client with no type check, no clamp and no server-side authority.
GrantCoins.OnServerEvent:Connect(function(player, amount)
	local wallet = player:FindFirstChild("Wallet")
	wallet.Value = wallet.Value + amount
end)

-- Defect 2: division with no zero / nil guard on the divisor. An empty roster
-- yields count == 0, and the "empty" branch divides by literal zero, which
-- poisons every later average with inf/NaN.
local function average(total, count)
	if count == 0 then
		return total / 0
	end
	return total / count
end

-- Defect 3: an RBXScriptConnection is captured and never disconnected, so the
-- callback keeps firing (and keeps the closure alive) after it is useless.
local playerAdded
playerAdded = Players.PlayerAdded:Connect(function(player)
	print(player.Name, average(10, 0))
end)

return average
